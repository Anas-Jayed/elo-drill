import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileJson,
  FolderPlus,
  Globe,
  KeyRound,
  Link2,
  Lock,
  RotateCcw,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  parseQuestionsJson,
  resolveMatchingCategory,
  SAMPLE_SCHEMA_JSON,
} from '../engine/poolParser';
import {
  buildDeckPackV1,
  checkDeckFeatureGate,
  isDeckPrivate,
  type DeckPackMeta,
  type QuestionProvenanceMap,
} from '../engine/deckPack';
import type { DeckProgressSummary } from '../engine/storage';
import {
  INITIAL_TOPIC_ELO,
  type CommunityPoolMeta,
  type ImportedSourceMeta,
  type PoolQuestion,
  type SavedDeck,
  type TopicStats,
} from '../types/quiz';
import { UI_TEXT, type Lang } from '../utils/i18n';
import {
  buildSameOriginPoolShareUrl,
  resolveSameOriginPoolUrl,
} from '../utils/communityUrl';
import { buildExportWarningNotice } from '../utils/exportNotice';
import { tierLabel } from '../utils/tierLabel';
import {
  analyzePoolQuestions,
  buildPoolQualityReportUrl,
  getPoolQualityFlags,
  getPoolQualityWarnings,
  type PoolQualitySummary,
} from '../utils/poolQuality';
import { lintParsedPool } from '../utils/poolLinter';
import { ByoGeneratePanel } from './ByoGeneratePanel';
import authoringPromptEnRaw from '../prompts/authoring-en.txt?raw';
import authoringPromptFrRaw from '../prompts/authoring-fr.txt?raw';
import followUpPromptEnRaw from '../prompts/followup-en.txt?raw';
import followUpPromptFrRaw from '../prompts/followup-fr.txt?raw';
import modEstimatedTimeEnRaw from '../prompts/modules/estimated-time-en.txt?raw';
import modEstimatedTimeFrRaw from '../prompts/modules/estimated-time-fr.txt?raw';
import modGlossaryEnRaw from '../prompts/modules/glossary-en.txt?raw';
import modGlossaryFrRaw from '../prompts/modules/glossary-fr.txt?raw';
import modNoTwinsEnRaw from '../prompts/modules/no-twins-en.txt?raw';
import modNoTwinsFrRaw from '../prompts/modules/no-twins-fr.txt?raw';
import modNoHintsEnRaw from '../prompts/modules/no-hints-en.txt?raw';
import modNoHintsFrRaw from '../prompts/modules/no-hints-fr.txt?raw';
import modNoOptionExplEnRaw from '../prompts/modules/no-option-explanations-en.txt?raw';
import modNoOptionExplFrRaw from '../prompts/modules/no-option-explanations-fr.txt?raw';
import modNoChapterNotesEnRaw from '../prompts/modules/no-chapter-notes-en.txt?raw';
import modNoChapterNotesFrRaw from '../prompts/modules/no-chapter-notes-fr.txt?raw';
import modPastPaperEnRaw from '../prompts/modules/past-paper-en.txt?raw';
import modPastPaperFrRaw from '../prompts/modules/past-paper-fr.txt?raw';
import modFixPromptEnRaw from '../prompts/modules/fix-prompt-en.txt?raw';
import modFixPromptFrRaw from '../prompts/modules/fix-prompt-fr.txt?raw';
import modCategoryExistingEnRaw from '../prompts/modules/category-existing-en.txt?raw';
import modCategoryExistingFrRaw from '../prompts/modules/category-existing-fr.txt?raw';
import modCategoryAutoEnRaw from '../prompts/modules/category-auto-en.txt?raw';
import modCategoryAutoFrRaw from '../prompts/modules/category-auto-fr.txt?raw';
import {
  BATCH_COUNT_DEFAULT,
  BATCH_COUNT_MAX,
  BATCH_COUNT_MIN,
  BATCH_COUNT_STEP,
  BATCH_TRUNCATION_HINT_ABOVE,
  buildBatchValues,
  normalizeQuestionCount,
  substitutePlaceholders,
} from '../prompts/batchPlan';
import {
  composeModularPrompt,
  DEFAULT_PROMPT_OPTIONS,
  estimatePromptTokens,
  type PromptBuilderOptions,
  type PromptModuleFragments,
} from '../prompts/promptBuilder';

const PROMPT_FRAGMENTS: Record<Lang, PromptModuleFragments> = {
  en: {
    estimatedTime: modEstimatedTimeEnRaw,
    glossary: modGlossaryEnRaw,
    noTwins: modNoTwinsEnRaw,
    noHints: modNoHintsEnRaw,
    noOptionExplanations: modNoOptionExplEnRaw,
    noChapterNotes: modNoChapterNotesEnRaw,
    pastPaper: modPastPaperEnRaw,
  },
  fr: {
    estimatedTime: modEstimatedTimeFrRaw,
    glossary: modGlossaryFrRaw,
    noTwins: modNoTwinsFrRaw,
    noHints: modNoHintsFrRaw,
    noOptionExplanations: modNoOptionExplFrRaw,
    noChapterNotes: modNoChapterNotesFrRaw,
    pastPaper: modPastPaperFrRaw,
  },
};

/** Idea #7: UI-facing result of a backup import (rendered by this modal). */
export interface ImportBackupUiResult {
  /** User cancelled the confirmation dialog — show NO notice. */
  cancelled?: boolean;
  ok: boolean;
  message: string;
  /** Rescue file to offer as a download (failed restore whose rollback failed). */
  rescueJson?: string;
  rescueFilename?: string;
}

/** Idea #7: restore confirmation dialog state (hosted by App, rendered here). */
export interface BackupConfirmState {
  kind: 'v2' | 'v1';
  dateLabel: string;
  decks: number;
  mistakes: number;
}

interface PoolManagerModalProps {
  mode: 'inline' | 'modal';
  isOpen: boolean;
  onClose: () => void;
  pool: PoolQuestion[];
  sources: ImportedSourceMeta[];
  savedDecks: SavedDeck[];
  activeDeckId: string | null;
  topicStats: Record<string, TopicStats>;
  seenQuestionIds: string[];
  onImportQuestions: (
    questions: PoolQuestion[],
    sourceName: string,
    persistAsDeck?: boolean,
    chapterNotes?: Record<string, string[]>,
    category?: string,
    deckPackMeta?: DeckPackMeta,
    questionProvenance?: QuestionProvenanceMap
  ) => {
    added: number;
    updated: number;
    storageWarning?: string;
  };
  onLoadDeck: (
    questions: PoolQuestion[],
    deckName: string,
    persistAsDeck?: boolean,
    knownDeckId?: string,
    chapterNotes?: Record<string, string[]>,
    category?: string,
    deckPackMeta?: DeckPackMeta,
    questionProvenance?: QuestionProvenanceMap
  ) => {
    ok?: boolean;
    storageWarning?: string;
  };
  onDeleteSavedDeck: (deckId: string) => void;
  onClearProgress: () => void;
  onClearPool: () => void;
  /** Reviewer 2026-12-24: export may return warnings (self-check failure,
   * dropped items, export failure) — the file is still offered, but the
   * user must see them. */
  onExportBackup?: () => { warnings: string[] } | undefined;
  /**
   * Idea #7: async import returning the UI result (message + optional rescue
   * file). The modal awaits it and renders the notice; on success the page
   * reloads, so the notice is only seen for failures/cancellations.
   */
  onImportBackup?: (rawJson: string) => Promise<ImportBackupUiResult>;
  /** Idea #7: v2/v1 restore confirmation dialog state (null = hidden). */
  backupConfirm?: BackupConfirmState | null;
  onBackupConfirm?: (ok: boolean) => void;
  categories?: string[];
  deckProgressSummaries?: Record<string, DeckProgressSummary>;
  onAddCategory?: (name: string) => void;
  onDeleteCategory?: (name: string) => void;
  onAssignDeckCategory?: (deckId: string, category: string | undefined) => void;
  lang: Lang;
  storageWarning?: string | null;
  /** Optional initial tab override (e.g. 'byo' right after OpenRouter PKCE callback). */
  initialTab?: 'community' | 'saved' | 'upload' | 'paste' | 'byo';
  /** Notice returned by the OpenRouter PKCE callback handler in App.tsx. */
  pkceNotice?: { kind: 'connected' | 'error'; message: string } | null;
}

const POOL_SEED_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function generatePoolSeed(): string {
  let out = '';
  for (let i = 0; i < 3; i++) {
    out += POOL_SEED_ALPHABET[Math.floor(Math.random() * POOL_SEED_ALPHABET.length)];
  }
  return out;
}

function normalizePromptText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').trim();
}

function buildFixPrompt(lang: Lang, errorSummary: string): string {
  const template = normalizePromptText(
    lang === 'fr' ? modFixPromptFrRaw : modFixPromptEnRaw
  );
  return substitutePlaceholders(template, { errorSummary });
}

/**
 * Dynamic copyable authoring prompt loaded from raw `.txt` files (avoiding TS
 * template-literal escape corruption). Injects the student's existing subject
 * categories (`JSON.stringify`-quoted) and a 3-char random `poolSeed` to stop
 * ID collisions across separate chats.
 */
function buildAuthoringPrompt(
  lang: Lang,
  categories: string[],
  poolSeed: string,
  questionCount: number,
  options: PromptBuilderOptions
): string {
  const catList = categories.map((name) => JSON.stringify(name)).join(', ');

  const categoryTemplate = normalizePromptText(
    lang === 'fr'
      ? categories.length > 0
        ? modCategoryExistingFrRaw
        : modCategoryAutoFrRaw
      : categories.length > 0
        ? modCategoryExistingEnRaw
        : modCategoryAutoEnRaw
  );
  const categoryLine = substitutePlaceholders(categoryTemplate, { catList });

  // Idea #10: compose base ?raw template + selected ?raw module fragments
  // and substitute placeholders in a single pass.
  return composeModularPrompt(
    lang === 'fr' ? authoringPromptFrRaw : authoringPromptEnRaw,
    PROMPT_FRAGMENTS[lang],
    options,
    { poolSeed, questionCount, categoryLine }
  );
}

/** Idea #6: the follow-up prompt now carries the same batch counts. */
function buildFollowUpPrompt(lang: Lang, questionCount: number): string {
  const template = normalizePromptText(
    lang === 'fr' ? followUpPromptFrRaw : followUpPromptEnRaw
  );
  return substitutePlaceholders(template, buildBatchValues(questionCount));
}

function summarizeQuestions(questions: PoolQuestion[]) {
  const elos = questions.map((q) => q.elo);
  const eloAvg =
    elos.length > 0 ? Math.round(elos.reduce((sum, e) => sum + e, 0) / elos.length) : 1000;
  const topics = [...new Set(questions.map((q) => q.topic))];
  return { eloAvg, topics };
}

function getDifficultyBadge(eloAvg: number, t: (typeof UI_TEXT)[Lang]) {
  if (eloAvg < 1075) {
    return {
      label: t.diffEasy,
      classes: 'border-[#10B981]/40 bg-[#0B2620] text-[#34D399]',
    };
  }
  if (eloAvg < 1260) {
    return {
      label: t.diffMedium,
      classes: 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]',
    };
  }
  return {
    label: t.diffHard,
    classes: 'border-[#EF4444]/40 bg-[#281118] text-[#F87171]',
  };
}

export function PoolManagerModal({
  mode,
  isOpen,
  onClose,
  pool,
  sources,
  savedDecks,
  activeDeckId,
  topicStats,
  seenQuestionIds,
  onImportQuestions,
  onLoadDeck,
  onDeleteSavedDeck,
  onClearProgress,
  onClearPool,
  onExportBackup,
  onImportBackup,
  backupConfirm = null,
  onBackupConfirm,
  categories = [],
  deckProgressSummaries = {},
  onAddCategory,
  onDeleteCategory,
  onAssignDeckCategory,
  lang,
  storageWarning = null,
  initialTab,
  pkceNotice = null,
}: PoolManagerModalProps) {
  const t = UI_TEXT[lang];
  const [poolSeed] = useState<string>(() => generatePoolSeed());
  // Idea #6: questions per batch — ephemeral by ruling; resets to the default
  // when the modal unmounts (the header chip keeps the current count visible).
  const [batchCount, setBatchCount] = useState<number>(BATCH_COUNT_DEFAULT);
  const [batchCountInput, setBatchCountInput] = useState<string>(
    String(BATCH_COUNT_DEFAULT)
  );
  const [promptOptions, setPromptOptions] = useState<PromptBuilderOptions>(() => ({
    ...DEFAULT_PROMPT_OPTIONS,
  }));
  const authoringPrompt = useMemo(
    () => buildAuthoringPrompt(lang, categories, poolSeed, batchCount, promptOptions),
    [lang, categories, poolSeed, batchCount, promptOptions]
  );
  const promptTokenEstimate = useMemo(
    () => estimatePromptTokens(authoringPrompt, batchCount, promptOptions),
    [authoringPrompt, batchCount, promptOptions]
  );
  const batchValues = useMemo(() => buildBatchValues(batchCount), [batchCount]);
  /** Normalize on blur/Enter only — never per keystroke (ruling (a)). */
  const commitBatchCountInput = () => {
    const normalized = normalizeQuestionCount(batchCountInput);
    if (normalized === null) {
      // Empty or invalid → revert to the last valid value.
      setBatchCountInput(String(batchCount));
      return;
    }
    setBatchCount(normalized);
    setBatchCountInput(String(normalized));
  };
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileImportActionRef = useRef<'isolated' | 'merge'>('isolated');
  const pasteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const [activeTab, setActiveTab] = useState<'community' | 'saved' | 'upload' | 'paste' | 'byo'>(
    initialTab ?? (savedDecks.length > 0 ? 'saved' : 'community')
  );
  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab]);
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('__all__');
  const [newCategoryInput, setNewCategoryInput] = useState('');
  const [importTargetCategory, setImportTargetCategory] = useState<string>('__auto__');
  const [communityPools, setCommunityPools] = useState<CommunityPoolMeta[]>([]);
  const [communityLoading, setCommunityLoading] = useState<boolean>(false);
  const [busyCommunityId, setBusyCommunityId] = useState<string | null>(null);
  const [copiedPoolLinkId, setCopiedPoolLinkId] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);

  // Fetch the community index exactly once per mount — never refetch on
  // open/close or mode toggles.
  useEffect(() => {
    let cancelled = false;
    setCommunityLoading(true);
    fetch(`${import.meta.env.BASE_URL}community/index.json`)
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (!cancelled && Array.isArray(data)) {
          setCommunityPools(data as CommunityPoolMeta[]);
        }
      })
      .catch(() => {
        if (!cancelled) setCommunityPools([]);
      })
      .finally(() => {
        if (!cancelled) setCommunityLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const [isDragging, setIsDragging] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    kind: 'success' | 'error' | 'warning';
    title: string;
    details: string[];
    fixPrompt?: string;
    /** Idea #5: per-file import sanity badges (success notices only). */
    quality?: { name: string; metrics: PoolQualitySummary; meta?: DeckPackMeta }[];
    /** Idea #7: rescue file download (restore failed AND rollback failed). */
    rescue?: { json: string; filename: string };
  } | null>(null);
  const [showSchema, setShowSchema] = useState(false);
  const [copiedSchema, setCopiedSchema] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedFollowUp, setCopiedFollowUp] = useState(false);
  const [copiedFixPrompt, setCopiedFixPrompt] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'progress' | 'pool' | null>(null);

  const topicBreakdown = useMemo(() => {
    const seenSet = new Set(seenQuestionIds);
    const map = new Map<
      string,
      { total: number; concepts: Set<string>; seen: number; elo: number }
    >();

    for (const q of pool) {
      let entry = map.get(q.topic);
      if (!entry) {
        entry = {
          total: 0,
          concepts: new Set<string>(),
          seen: 0,
          elo: Math.round(topicStats[q.topic]?.elo ?? INITIAL_TOPIC_ELO),
        };
        map.set(q.topic, entry);
      }
      entry.total += 1;
      entry.concepts.add(q.conceptId);
      if (seenSet.has(q.id)) entry.seen += 1;
    }

    return [...map.entries()].map(([topic, info]) => ({
      topic,
      total: info.total,
      concepts: info.concepts.size,
      unseen: info.total - info.seen,
      elo: info.elo,
    }));
  }, [pool, seenQuestionIds, topicStats]);

  const filteredSavedDecks = useMemo(() => {
    if (selectedCategoryFilter === '__all__') return savedDecks;
    if (selectedCategoryFilter === '__uncategorized__') {
      return savedDecks.filter((d) => !d.category);
    }
    return savedDecks.filter(
      (d) => d.category?.toLowerCase() === selectedCategoryFilter.toLowerCase()
    );
  }, [savedDecks, selectedCategoryFilter]);

  const activeDeckLabel = useMemo(() => {
    const match = savedDecks.find((d) => d.id === activeDeckId);
    const raw = (match?.name || sources[0]?.name?.replace(/\.json$/i, '') || '').trim();
    if (!raw) return null;
    return raw.length > 24 ? `${raw.slice(0, 23).trimEnd()}…` : raw;
  }, [activeDeckId, savedDecks, sources]);

  const activePoolSeeds = useMemo(() => {
    const seeds = new Set<string>();
    for (const q of pool) {
      const m = /^b\d{2}-([a-z0-9]{3})-/i.exec(q.id);
      if (m) seeds.add(m[1].toLowerCase());
    }
    return seeds;
  }, [pool]);

  const looksLikeFollowUpBatch = useMemo(() => {
    if (pool.length === 0 || activePoolSeeds.size === 0 || pasteText.trim().length < 20) {
      return false;
    }
    const re = /"b\d{2}-([a-z0-9]{3})-/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(pasteText)) !== null) {
      if (activePoolSeeds.has(match[1].toLowerCase())) return true;
    }
    return false;
  }, [activePoolSeeds, pasteText, pool.length]);

  const addToActiveLabel = activeDeckLabel
    ? t.addToActiveDeckBtn(activeDeckLabel)
    : t.addToActiveDeckFallback;

  const handleAddSubjectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newCategoryInput.trim();
    if (!trimmed || !onAddCategory) return;
    onAddCategory(trimmed);
    setNewCategoryInput('');
  };

  if (mode === 'modal' && !isOpen) return null;

  const handleFiles = async (
    fileList: FileList | File[],
    modeOverride: 'isolated' | 'merge' = 'isolated'
  ) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    let totalAdded = 0;
    let totalUpdated = 0;
    let lastRoutedCategory: string | undefined;
    let doneSentinelSeen = false;
    const allErrors: string[] = [];
    let storageWarning: string | undefined;
    // Idea #8: pool-linter quality warnings (warn only — never block).
    const linterWarnings: string[] = [];
    // Idea #5: one sanity-badge row per file, analyzed BEFORE merge/dedupe so
    // a good file can't hide a bad one in an aggregate.
    const qualityRows: { name: string; metrics: PoolQualitySummary; meta?: DeckPackMeta }[] = [];

    for (const file of files) {
      if (!file.name.toLowerCase().endsWith('.json') && file.type !== 'application/json') {
        allErrors.push(`${file.name}: skipped (not a .json file).`);
        continue;
      }

      try {
        const text = await file.text();
        if (text.trim().startsWith('ELO_DRILL_DONE')) {
          doneSentinelSeen = true;
          continue;
        }
        const parsed = parseQuestionsJson(text);
        if (parsed.errors.length > 0) {
          allErrors.push(
            ...parsed.errors.slice(0, 5).map((e) => `${file.name} — ${e}`)
          );
          if (parsed.errors.length > 5) {
            allErrors.push(`${file.name} — ...and ${parsed.errors.length - 5} more issues.`);
          }
        }

        // Idea #8: pool linter. BLOCKING findings share the canonical rules
        // with backup.ts (a flagged file is not imported); quality findings
        // are warnings only and never block.
        const lint = lintParsedPool(parsed);
        if (lint.blocking.length > 0) {
          allErrors.push(
            ...lint.blocking.slice(0, 5).map((msg) => `${file.name} — ${msg}`)
          );
          if (lint.blocking.length > 5) {
            allErrors.push(`${file.name} — ...and ${lint.blocking.length - 5} more issues.`);
          }
          continue;
        }
        linterWarnings.push(...lint.warnings.map((msg) => `${file.name} — ${msg}`));

        if (parsed.questions.length > 0) {
          const resolvedCategory =
            importTargetCategory !== '__auto__'
              ? importTargetCategory
              : resolveMatchingCategory(parsed.category, categories);
          if (resolvedCategory) lastRoutedCategory = resolvedCategory;

          if (modeOverride === 'isolated' || pool.length === 0) {
            const res = onLoadDeck(
              parsed.questions,
              file.name,
              true,
              undefined,
              parsed.chapterNotes,
              resolvedCategory,
              parsed.deckPackMeta
            );
            if (res.ok === false) {
              allErrors.push(`${file.name} — ${res.storageWarning ?? t.importFailedTitle}`);
              continue;
            }
            qualityRows.push({
              name: file.name,
              metrics: analyzePoolQuestions(parsed.questions),
              meta: parsed.deckPackMeta,
            });
            totalAdded += parsed.questions.length;
            if (res.storageWarning) storageWarning = res.storageWarning;
          } else {
            qualityRows.push({
              name: file.name,
              metrics: analyzePoolQuestions(parsed.questions),
              meta: parsed.deckPackMeta,
            });
            const res = onImportQuestions(
              parsed.questions,
              file.name,
              true,
              parsed.chapterNotes,
              resolvedCategory,
              parsed.deckPackMeta
            );
            totalAdded += res.added;
            totalUpdated += res.updated;
            if (res.storageWarning) storageWarning = res.storageWarning;
          }
        }
      } catch (err) {
        allErrors.push(
          `${file.name}: failed to read (${err instanceof Error ? err.message : 'unknown error'}).`
        );
      }
    }

    if (fileInputRef.current) fileInputRef.current.value = '';

    if (totalAdded > 0 || totalUpdated > 0) {
      const details: string[] = [];
      if (lastRoutedCategory) details.push(t.routedToSubject(lastRoutedCategory));
      if (storageWarning) details.push(storageWarning);
      if (allErrors.length > 0) details.push(...allErrors);
      if (linterWarnings.length > 0) {
        details.push(...linterWarnings.slice(0, 5));
        if (linterWarnings.length > 5) {
          details.push(`...and ${linterWarnings.length - 5} more lint warnings.`);
        }
      }
      setStatusNotice({
        kind: 'success',
        title: t.mergedSuccess(totalAdded, totalUpdated),
        details,
        ...(qualityRows.length > 0 ? { quality: qualityRows } : {}),
      });
    } else if (doneSentinelSeen && allErrors.length === 0) {
      setStatusNotice({
        kind: 'success',
        title: t.courseFullyCoveredTitle,
        details: [t.courseFullyCoveredDesc],
      });
    } else {
      setShowSchema(true);
      setStatusNotice({
        kind: 'error',
        title: t.importFailedTitle,
        details: [t.jsonFormatReminder, ...allErrors],
        ...(allErrors.length > 0
          ? { fixPrompt: buildFixPrompt(lang, allErrors.slice(0, 3).join('\n')) }
          : {}),
      });
    }
  };

  const handlePasteImport = (
    action: 'isolated' | 'merge' = 'isolated',
    rawOverride?: string
  ) => {
    const raw = rawOverride ?? pasteText;
    if (raw.trim().startsWith('ELO_DRILL_DONE')) {
      setStatusNotice({
        kind: 'success',
        title: t.courseFullyCoveredTitle,
        details: [t.courseFullyCoveredDesc],
      });
      setPasteText('');
      return;
    }
    const parsed = parseQuestionsJson(raw);
    // Idea #8: pool linter — blocking findings (shared canonical rules with
    // backup.ts) fail the paste; quality findings are warnings only.
    const lint = lintParsedPool(parsed);
    if (parsed.questions.length === 0 || lint.blocking.length > 0) {
      setShowSchema(true);
      setStatusNotice({
        kind: 'error',
        title: t.pasteFailedTitle,
        details: [
          t.jsonFormatReminder,
          ...parsed.errors.slice(0, 6),
          ...lint.blocking.slice(0, 6),
        ],
        ...(parsed.errors.length + lint.blocking.length > 0
          ? {
              fixPrompt: buildFixPrompt(
                lang,
                [...parsed.errors, ...lint.blocking].slice(0, 3).join('\n')
              ),
            }
          : {}),
      });
      return;
    }

    const resolvedCategory =
      importTargetCategory !== '__auto__'
        ? importTargetCategory
        : resolveMatchingCategory(parsed.category, categories);
    const label = resolvedCategory
      ? `${resolvedCategory} (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`
      : `Pasted JSON (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`;

    const details: string[] = [];
    if (resolvedCategory) details.push(t.routedToSubject(resolvedCategory));

    const quality = [
      {
        name: label,
        metrics: analyzePoolQuestions(parsed.questions),
        meta: parsed.deckPackMeta,
      },
    ];

    if (action === 'isolated' || pool.length === 0) {
      const res = onLoadDeck(
        parsed.questions,
        label,
        true,
        undefined,
        parsed.chapterNotes,
        resolvedCategory,
        parsed.deckPackMeta
      );
      if (res.ok === false) {
        setStatusNotice({
          kind: 'error',
          title: t.pasteFailedTitle,
          details: [res.storageWarning ?? t.importFailedTitle],
        });
        return;
      }
      if (res.storageWarning) details.push(res.storageWarning);
      if (parsed.errors.length > 0) details.push(...parsed.errors.slice(0, 5));
      if (lint.warnings.length > 0) details.push(...lint.warnings.slice(0, 5));
      setStatusNotice({
        kind: 'success',
        title: t.loadedPoolSuccess(label, parsed.questions.length),
        details,
        quality,
      });
    } else {
      const res = onImportQuestions(
        parsed.questions,
        label,
        true,
        parsed.chapterNotes,
        resolvedCategory,
        parsed.deckPackMeta
      );
      if (res.storageWarning) details.push(res.storageWarning);
      if (parsed.errors.length > 0) details.push(...parsed.errors.slice(0, 5));
      if (lint.warnings.length > 0) details.push(...lint.warnings.slice(0, 5));
      setStatusNotice({
        kind: 'success',
        title: t.mergedSuccess(res.added, res.updated),
        details,
        quality,
      });
    }
    setPasteText('');
  };

  const handlePasteFromClipboard = async () => {
    setClipboardNotice(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      setClipboardNotice(t.clipboardDeniedMsg);
      pasteTextareaRef.current?.focus();
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setClipboardNotice(t.clipboardEmptyMsg);
        pasteTextareaRef.current?.focus();
        return;
      }
      setPasteText(text);
      if (pool.length === 0) {
        handlePasteImport('isolated', text);
      }
    } catch {
      setClipboardNotice(t.clipboardDeniedMsg);
      pasteTextareaRef.current?.focus();
    }
  };

  const handleCopySchema = async () => {
    try {
      await navigator.clipboard.writeText(SAMPLE_SCHEMA_JSON);
      setCopiedSchema(true);
      setTimeout(() => setCopiedSchema(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(authoringPrompt);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleCopyFollowUp = async () => {
    try {
      await navigator.clipboard.writeText(
        buildFollowUpPrompt(lang, batchCount)
      );
      setCopiedFollowUp(true);
      setTimeout(() => setCopiedFollowUp(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleCopyFixPrompt = async (prompt: string) => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedFixPrompt(true);
      setTimeout(() => setCopiedFixPrompt(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !onImportBackup) return;
    try {
      const text = await file.text();
      // Idea #7: App owns parse/validate/confirm/restore; this just renders
      // the returned UI result. On success the page reloads immediately.
      const result = await onImportBackup(text);
      if (!result.cancelled) {
        setStatusNotice({
          kind: result.ok ? 'success' : 'error',
          title: result.message,
          details: [],
          rescue: result.rescueJson
            ? {
                json: result.rescueJson,
                filename: result.rescueFilename ?? 'elo-drill-rescue.json',
              }
            : undefined,
        });
      }
    } catch {
      setStatusNotice({ kind: 'error', title: t.backupInvalidMsg, details: [] });
    } finally {
      if (backupInputRef.current) backupInputRef.current.value = '';
    }
  };

  /** Idea #7: download a rescue file (rollback failure / corrupt evidence). */
  const downloadRescueJson = (json: string, filename: string) => {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleCommunitySelect = async (
    item: CommunityPoolMeta,
    action: 'load' | 'merge'
  ) => {
    setBusyCommunityId(item.id);
    try {
      const resolvedFile = resolveSameOriginPoolUrl(item.file, import.meta.env.BASE_URL);
      if (!resolvedFile) {
        throw new Error('Unsafe community pool URL');
      }
      const res = await fetch(resolvedFile);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const parsed = parseQuestionsJson(text);
      if (parsed.questions.length === 0) {
        setStatusNotice({
          kind: 'error',
          title: t.communityFetchError,
          details: parsed.errors.slice(0, 4),
        });
        return;
      }
      // Idea #8: starter/community packs are vetted by the same linter as
      // file and paste imports — blocking findings refuse the pool, quality
      // findings ride along as warnings.
      const lint = lintParsedPool(parsed);
      if (lint.blocking.length > 0) {
        setStatusNotice({
          kind: 'error',
          title: t.importFailedTitle,
          details: lint.blocking.slice(0, 4),
        });
        return;
      }
      const communityMeta: DeckPackMeta = {
        ...(parsed.deckPackMeta ?? {
          deckId: item.id,
          revision: 1,
          languages: item.lang ? [item.lang] : [],
          attribution: [{ name: item.author }],
          requires: [],
          ext: {},
          sourceKind: 'legacy-object' as const,
        }),
        deckId:
          parsed.deckPackMeta?.sourceKind === 'deckpack-v1'
            ? parsed.deckPackMeta.deckId
            : item.id,
        title: item.name,
        origin: 'community',
        shareable: true,
        license: parsed.deckPackMeta?.license ?? 'CC-BY-4.0',
      };
      if (action === 'load') {
        const resLoad = onLoadDeck(
          parsed.questions,
          item.name,
          true,
          undefined,
          parsed.chapterNotes,
          undefined,
          communityMeta
        );
        if (resLoad.ok === false) {
          setStatusNotice({
            kind: 'error',
            title: t.importFailedTitle,
            details: resLoad.storageWarning ? [resLoad.storageWarning] : [],
          });
          return;
        }
        setStatusNotice({
          kind: 'success',
          title: t.loadedPoolSuccess(item.name, parsed.questions.length),
          details: [
            ...(resLoad.storageWarning ? [resLoad.storageWarning] : []),
            ...lint.warnings.slice(0, 4),
          ],
          quality: [
            { name: item.name, metrics: analyzePoolQuestions(parsed.questions), meta: communityMeta },
          ],
        });
      } else {
        const resMerge = onImportQuestions(
          parsed.questions,
          item.name,
          true,
          parsed.chapterNotes,
          undefined,
          communityMeta
        );
        setStatusNotice({
          kind: 'success',
          title: t.mergedSuccess(resMerge.added, resMerge.updated),
          details: [
            ...(resMerge.storageWarning ? [resMerge.storageWarning] : []),
            ...lint.warnings.slice(0, 4),
          ],
          quality: [
            { name: item.name, metrics: analyzePoolQuestions(parsed.questions), meta: communityMeta },
          ],
        });
      }
    } catch {
      setStatusNotice({
        kind: 'error',
        title: t.communityFetchError,
        details: [],
      });
    } finally {
      setBusyCommunityId(null);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleFiles(e.dataTransfer.files);
    }
  };

  const panelContent = (
    <div className="flex flex-col">
      {/* Header */}
      <div className="flex items-start justify-between gap-4 border-b border-[#1B2434] px-6 py-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-[#F8FAFC]">
            {pool.length === 0 ? 'ELO Drill' : t.managePoolTitle}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-[#94A3B8]">
            {pool.length === 0 ? t.heroPitch : t.poolSubtitle}
          </p>
          <p className="mt-1.5 text-xs text-[#94A3B8]">
            {t.needJsonPrefix}{' '}
            <a
              href={`${import.meta.env.BASE_URL}README/`}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono font-medium text-[#38BDF8] underline decoration-[#38BDF8]/40 underline-offset-2 transition-colors hover:text-[#7DD3FC]"
            >
              {t.guideLinkLabel}
            </a>{' '}
            {t.needJsonSuffix}
          </p>
        </div>
        {pool.length > 0 && (
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-md bg-[#E2E8F0] px-3.5 py-1.5 text-xs font-semibold text-[#0B0F17] transition-colors hover:bg-[#F8FAFC]"
          >
            {t.resumeQuiz}
          </button>
        )}
      </div>

      {/* Body */}
      <div className="space-y-5 px-6 py-5">
        {/* Storage quota warning banner (non-blocking) */}
        {storageWarning && (
          <div className="flex items-start gap-2 rounded-lg border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-3.5 py-2.5 text-xs text-[#FDE68A]">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="leading-relaxed">{storageWarning}</span>
          </div>
        )}

        {/* Input Method Tabs */}
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#1B2434] bg-[#090D15] p-1 sm:grid-cols-5">
          <button
            type="button"
            onClick={() => setActiveTab('community')}
            className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'community'
                ? 'bg-[#172133] text-[#F8FAFC]'
                : 'text-[#94A3B8] hover:text-[#E2E8F0]'
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            <span>{t.tabCommunity}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('saved')}
            className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'saved'
                ? 'bg-[#172133] text-[#F8FAFC]'
                : 'text-[#94A3B8] hover:text-[#E2E8F0]'
            }`}
          >
            <Bookmark className="h-3.5 w-3.5" />
            <span>{t.tabSaved(savedDecks.length)}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('upload')}
            className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'upload'
                ? 'bg-[#172133] text-[#F8FAFC]'
                : 'text-[#94A3B8] hover:text-[#E2E8F0]'
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            <span>{t.tabUpload}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('paste')}
            className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'paste'
                ? 'bg-[#172133] text-[#F8FAFC]'
                : 'text-[#94A3B8] hover:text-[#E2E8F0]'
            }`}
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
            <span>{t.tabPaste}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('byo')}
            className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'byo'
                ? 'bg-[#172133] text-[#7DD3FC]'
                : 'text-[#94A3B8] hover:text-[#E2E8F0]'
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>{t.tabByo}</span>
          </button>
        </div>

        {/* Active Tab Content */}
        {activeTab === 'community' ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-[#94A3B8]">{t.communitySubtitle}</p>
              <a
                href="https://github.com/Anas-Jayed/elo-drill/issues/new?template=community-pool.md"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#0F1522] px-2.5 py-1 text-[11px] font-medium text-[#7DD3FC] transition-colors hover:border-[#38BDF8]/60 hover:bg-[#112238]"
              >
                <ExternalLink className="h-3 w-3" />
                <span>{t.communityUploadSoon}</span>
              </a>
            </div>

            {communityLoading ? (
              <div className="rounded-lg border border-[#1B2434] bg-[#090D15] px-4 py-6 text-center text-xs text-[#64748B]">
                {t.communityLoading}
              </div>
            ) : communityPools.length === 0 ? (
              <div className="rounded-lg border border-[#1B2434] bg-[#090D15] px-4 py-6 text-center text-xs text-[#64748B]">
                {t.communityEmpty}
              </div>
            ) : (
              <div className="space-y-2.5">
                {communityPools.map((item) => {
                  const diff = getDifficultyBadge(item.eloAvg, t);
                  return (
                  <div
                    key={item.id}
                    className="group relative rounded-lg border border-[#1E293B] bg-[#090D15] p-3.5 transition-colors hover:border-[#38BDF8]/50"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-display text-sm font-semibold text-[#F8FAFC]">
                            {item.name}
                          </span>
                          {item.lang && (
                            <span className="rounded border border-[#38BDF8]/35 bg-[#0E1E30] px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-[#7DD3FC]">
                              {item.lang}
                            </span>
                          )}
                          <span className="rounded bg-[#112238] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#7DD3FC]">
                            {t.questionsShort(item.questionCount)}
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${diff.classes}`}
                          >
                            {diff.label}
                          </span>
                          {item.level && (
                            <span className="rounded border border-[#243247] bg-[#111827] px-1.5 py-0.5 font-mono text-[10px] text-[#94A3B8]">
                              {item.level}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
                          {item.description}
                        </p>
                        <p className="mt-1 font-mono text-[10.5px] text-[#64748B]">
                          {item.author}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1">
                          {item.topics.map((tp) => (
                            <span
                              key={tp}
                              className="rounded border border-[#1E293B] bg-[#111827] px-1.5 py-0.5 text-[10px] text-[#CBD5E1]"
                            >
                              {tp}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (typeof window === 'undefined') return;
                            const shareUrl = buildSameOriginPoolShareUrl(
                              item.id,
                              window.location.href
                            );
                            if (!shareUrl || !navigator.clipboard) return;
                            navigator.clipboard
                              .writeText(shareUrl)
                              .then(() => {
                                setCopiedPoolLinkId(item.id);
                                setTimeout(
                                  () =>
                                    setCopiedPoolLinkId((cur) =>
                                      cur === item.id ? null : cur
                                    ),
                                  1800
                                );
                              })
                              .catch(() => {
                                // Clipboard unavailable
                              });
                          }}
                          title={
                            copiedPoolLinkId === item.id
                              ? t.poolLinkCopied
                              : t.copyPoolLink
                          }
                          aria-label={
                            copiedPoolLinkId === item.id
                              ? t.poolLinkCopied
                              : `${t.copyPoolLink}: ${item.name}`
                          }
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-xs font-medium transition-colors ${
                            copiedPoolLinkId === item.id
                              ? 'border-[#10B981]/50 bg-[#0B2620] text-[#34D399]'
                              : 'border-[#243247] bg-[#111827] text-[#94A3B8] hover:border-[#38BDF8]/50 hover:text-[#E2E8F0]'
                          }`}
                        >
                          {copiedPoolLinkId === item.id ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Link2 className="h-3.5 w-3.5" />
                          )}
                          <span className="hidden sm:inline">
                            {copiedPoolLinkId === item.id
                              ? t.poolLinkCopied
                              : t.copyPoolLink}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={busyCommunityId === item.id}
                          onClick={() => void handleCommunitySelect(item, 'load')}
                          className="rounded-md bg-[#38BDF8] px-3.5 py-1.5 text-xs font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC] disabled:opacity-50"
                        >
                          {pool.length === 0 ? t.tryNowBtn : t.loadDeckBtn}
                        </button>
                        {pool.length > 0 && (
                          <button
                            type="button"
                            disabled={busyCommunityId === item.id}
                            onClick={() => void handleCommunitySelect(item, 'merge')}
                            className="rounded-md border border-[#243247] bg-[#111827] px-2.5 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#F8FAFC] disabled:opacity-50"
                          >
                            {t.mergeDeckBtn}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === 'saved' ? (
          <div className="space-y-3">
            <p className="text-xs text-[#94A3B8]">{t.savedSubtitle}</p>

            {/* Subject Categories Bar */}
            {onAddCategory && (
              <div className="space-y-2 rounded-lg border border-[#1B2434] bg-[#090D15] p-2.5">
                <form onSubmit={handleAddSubjectSubmit} className="flex items-center gap-2">
                  <FolderPlus className="h-3.5 w-3.5 shrink-0 text-[#38BDF8]" />
                  <input
                    type="text"
                    value={newCategoryInput}
                    onChange={(e) => setNewCategoryInput(e.target.value)}
                    placeholder={t.addSubjectPlaceholder}
                    maxLength={60}
                    className="min-w-0 flex-1 rounded border border-[#1E293B] bg-[#0D1320] px-2.5 py-1 text-xs text-[#F8FAFC] placeholder-[#475569] focus:border-[#38BDF8] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={newCategoryInput.trim().length === 0}
                    className="rounded border border-[#38BDF8]/40 bg-[#0E1E30] px-2.5 py-1 text-xs font-semibold text-[#7DD3FC] transition-colors hover:bg-[#132942] disabled:opacity-40"
                  >
                    {t.addSubjectBtn}
                  </button>
                </form>

                {(categories.length > 0 || savedDecks.some((d) => !d.category)) && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSelectedCategoryFilter('__all__')}
                      className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        selectedCategoryFilter === '__all__'
                          ? 'border-[#38BDF8]/60 bg-[#0E1E30] text-[#7DD3FC]'
                          : 'border-[#1E293B] bg-[#111827] text-[#94A3B8] hover:text-[#E2E8F0]'
                      }`}
                    >
                      {t.allSubjects} ({savedDecks.length})
                    </button>
                    {categories.map((cat) => {
                      const count = savedDecks.filter(
                        (d) => d.category?.toLowerCase() === cat.toLowerCase()
                      ).length;
                      const active =
                        selectedCategoryFilter.toLowerCase() === cat.toLowerCase();
                      return (
                        <span
                          key={cat}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                            active
                              ? 'border-[#38BDF8]/60 bg-[#0E1E30] text-[#7DD3FC]'
                              : 'border-[#1E293B] bg-[#111827] text-[#CBD5E1] hover:border-[#334155]'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => setSelectedCategoryFilter(cat)}
                            className="inline-flex items-center gap-1"
                          >
                            <Tag className="h-2.5 w-2.5 opacity-70" />
                            <span>
                              {cat} ({count})
                            </span>
                          </button>
                          {onDeleteCategory && (
                            <button
                              type="button"
                              onClick={() => {
                                if (active) setSelectedCategoryFilter('__all__');
                                onDeleteCategory(cat);
                              }}
                              className="ml-0.5 rounded text-[#64748B] hover:text-[#F87171]"
                              aria-label={`Remove ${cat}`}
                            >
                              <X className="h-2.5 w-2.5" />
                            </button>
                          )}
                        </span>
                      );
                    })}
                    {categories.length > 0 && savedDecks.some((d) => !d.category) && (
                      <button
                        type="button"
                        onClick={() => setSelectedCategoryFilter('__uncategorized__')}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          selectedCategoryFilter === '__uncategorized__'
                            ? 'border-[#38BDF8]/60 bg-[#0E1E30] text-[#7DD3FC]'
                            : 'border-[#1E293B] bg-[#111827] text-[#64748B] hover:text-[#CBD5E1]'
                        }`}
                      >
                        {t.uncategorizedLabel} ({savedDecks.filter((d) => !d.category).length})
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {filteredSavedDecks.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#243247] bg-[#090D15] px-4 py-6 text-center text-xs text-[#64748B]">
                {t.savedEmpty}
              </div>
            ) : (
              <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                {filteredSavedDecks.map((deck) => {
                  const stats = summarizeQuestions(deck.questions);
                  const diff = getDifficultyBadge(stats.eloAvg, t);
                  const isActive = activeDeckId === deck.id;
                  const progSummary = deckProgressSummaries[deck.id];
                  const deckIsPrivate = isDeckPrivate(
                    deck.deckPackMeta ?? { shareable: deck.shareable ?? false },
                    deck.questionProvenance
                  );
                  return (
                    <div
                      key={deck.id}
                      title={`${t.topicsHoverLabel} ${stats.topics.join(', ')}`}
                      className={`group rounded-lg border bg-[#090D15] p-3 transition-colors ${
                        isActive
                          ? 'border-[#10B981]/50'
                          : 'border-[#1E293B] hover:border-[#38BDF8]/50'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate font-display text-sm font-semibold text-[#F8FAFC]">
                              {deck.name}
                            </span>
                            {isActive && (
                              <span className="rounded bg-[#0B2620] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#34D399]">
                                {t.activeBadge}
                              </span>
                            )}
                            {deckIsPrivate && (
                              <span
                                className="inline-flex items-center gap-1 rounded border border-[#F59E0B]/40 bg-[#261B0A] px-1.5 py-0.5 text-[10px] font-medium text-[#FDE68A]"
                                title={t.privateBackupNotice}
                              >
                                <Lock className="h-2.5 w-2.5" />
                                {t.privateDeckBadge}
                              </span>
                            )}
                            {deck.category && (
                              <span className="inline-flex items-center gap-1 rounded border border-[#38BDF8]/30 bg-[#0E1E30] px-1.5 py-0.5 text-[10px] font-medium text-[#7DD3FC]">
                                <Tag className="h-2.5 w-2.5" />
                                {deck.category}
                              </span>
                            )}
                            <span className="rounded bg-[#112238] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#7DD3FC]">
                              {t.questionsShort(deck.questions.length)}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${diff.classes}`}
                            >
                              {diff.label}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2">
                            {progSummary && (
                              <span
                                className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums"
                                title={
                                  progSummary.answered > 0
                                    ? `Elo ${progSummary.avgElo}`
                                    : undefined
                                }
                              >
                                {progSummary.answered > 0
                                  ? t.deckProgressBadge(
                                      tierLabel(progSummary.avgElo, t),
                                      progSummary.answered,
                                      progSummary.accuracyPct
                                    )
                                  : t.levelNew}
                              </span>
                            )}
                            {onAssignDeckCategory && categories.length > 0 && (
                              <select
                                value={deck.category ?? ''}
                                onChange={(e) =>
                                  onAssignDeckCategory(
                                    deck.id,
                                    e.target.value || undefined
                                  )
                                }
                                aria-label={`Subject for ${deck.name}`}
                                className="rounded border border-[#1E293B] bg-[#0D1320] px-1.5 py-0.5 text-[10px] text-[#94A3B8] focus:border-[#38BDF8] focus:outline-none"
                              >
                                <option value="">{t.uncategorizedLabel}</option>
                                {categories.map((cat) => (
                                  <option key={cat} value={cat}>
                                    {cat}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                          <div className="mt-1.5 hidden flex-wrap gap-1 group-hover:flex">
                            {stats.topics.map((tp) => (
                              <span
                                key={tp}
                                className="rounded border border-[#1E293B] bg-[#111827] px-1.5 py-0.5 text-[10px] text-[#CBD5E1]"
                              >
                                {tp}
                              </span>
                            ))}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              const pack = buildDeckPackV1({
                                questions: deck.questions,
                                title: deck.name,
                                meta: deck.deckPackMeta ?? {
                                  shareable: deck.shareable ?? false,
                                },
                                category: deck.category,
                                chapterNotes: deck.chapterNotes,
                                provenance: deck.questionProvenance,
                              });
                              const slug = deck.name
                                .toLowerCase()
                                .replace(/[^a-z0-9]+/g, '-')
                                .replace(/^-|-$/g, '') || 'deck';
                              downloadRescueJson(
                                JSON.stringify(pack, null, 2),
                                `${slug}${deckIsPrivate ? '-private-local-backup' : ''}.deckpack.json`
                              );
                            }}
                            title={
                              deckIsPrivate ? t.exportPrivateBackupBtn : t.exportDeckPackBtn
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-[#243247] bg-[#111827] px-2 py-1 text-xs font-medium text-[#94A3B8] transition-colors hover:border-[#38BDF8]/50 hover:text-[#E2E8F0]"
                          >
                            <Download className="h-3 w-3" />
                            <span className="hidden sm:inline">
                              {deckIsPrivate ? t.exportPrivateBackupBtn : t.exportDeckPackBtn}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const res = onLoadDeck(
                                deck.questions,
                                deck.name,
                                false,
                                deck.id,
                                deck.chapterNotes,
                                deck.category,
                                deck.deckPackMeta,
                                deck.questionProvenance
                              );
                              if (res.ok === false) {
                                setStatusNotice({
                                  kind: 'error',
                                  title: t.importFailedTitle,
                                  details: res.storageWarning ? [res.storageWarning] : [],
                                });
                                return;
                              }
                              setStatusNotice({
                                kind: 'success',
                                title: t.loadedPoolSuccess(deck.name, deck.questions.length),
                                details: res.storageWarning ? [res.storageWarning] : [],
                              });
                            }}
                            className="rounded-md bg-[#38BDF8] px-2.5 py-1 text-xs font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC]"
                          >
                            {t.loadDeckBtn}
                          </button>
                          {pool.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                const res = onImportQuestions(
                                  deck.questions,
                                  deck.name,
                                  false,
                                  deck.chapterNotes,
                                  deck.category,
                                  deck.deckPackMeta,
                                  deck.questionProvenance
                                );
                                setStatusNotice({
                                  kind: 'success',
                                  title: t.mergedSuccess(res.added, res.updated),
                                  details: res.storageWarning ? [res.storageWarning] : [],
                                });
                              }}
                              className="rounded-md border border-[#243247] bg-[#111827] px-2.5 py-1 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#F8FAFC]"
                            >
                              {t.mergeDeckBtn}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onDeleteSavedDeck(deck.id)}
                            className="rounded-md p-1 text-[#64748B] transition-colors hover:bg-[#231016] hover:text-[#F87171]"
                            aria-label={`Delete ${deck.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === 'upload' ? (
          <div className="space-y-3">
            {/* Subject routing control */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#1B2434] bg-[#090D15] px-3 py-2 text-xs">
              <label className="flex items-center gap-2 text-[#94A3B8]">
                <span>{t.targetSubjectLabel}:</span>
                <select
                  value={importTargetCategory}
                  onChange={(e) => setImportTargetCategory(e.target.value)}
                  className="rounded border border-[#243247] bg-[#0D1320] px-2 py-1 text-xs text-[#E2E8F0] focus:border-[#38BDF8] focus:outline-none"
                >
                  <option value="__auto__">{t.autoFromJson}</option>
                  {categories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              className={`rounded-lg border border-dashed px-6 py-8 text-center transition-colors ${
                isDragging
                  ? 'border-[#38BDF8] bg-[#38BDF8]/10'
                  : 'border-[#29384F] bg-[#090D15] hover:border-[#3B5070]'
              }`}
            >
              <FileJson className="mx-auto h-7 w-7 text-[#38BDF8]" />
              <p className="mt-3 font-display text-sm font-semibold text-[#F8FAFC]">
                {t.dropTitle}
              </p>
              <p className="mt-1 text-xs text-[#94A3B8]">
                {t.dropSubtitle}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    fileImportActionRef.current = 'isolated';
                    fileInputRef.current?.click();
                  }}
                  className="rounded-md bg-[#38BDF8] px-4 py-2 text-xs font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC]"
                >
                  {t.chooseFilesBtn}
                </button>
                {pool.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      fileImportActionRef.current = 'merge';
                      fileInputRef.current?.click();
                    }}
                    className="rounded-md border border-[#243247] bg-[#111827] px-3.5 py-2 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#F8FAFC]"
                  >
                    {addToActiveLabel}
                  </button>
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                multiple
                className="hidden"
                onChange={(e) => {
                  const action = fileImportActionRef.current;
                  fileImportActionRef.current = 'isolated';
                  if (e.target.files) void handleFiles(e.target.files, action);
                }}
              />
            </div>
          </div>
        ) : activeTab === 'byo' ? (
          <ByoGeneratePanel
            authoringPrompt={authoringPrompt}
            batchCount={batchCount}
            lang={lang}
            pkceNotice={pkceNotice}
            onImportGeneratedDeck={(questions, title, notes, meta) => {
              const res = onLoadDeck(questions, title, true, undefined, notes, undefined, meta);
              if (res.ok === false) {
                setStatusNotice({
                  kind: 'error',
                  title: t.importFailedTitle,
                  details: res.storageWarning ? [res.storageWarning] : [],
                });
                return;
              }
              setStatusNotice({
                kind: 'success',
                title: t.loadedPoolSuccess(title, questions.length),
                details: res.storageWarning ? [res.storageWarning] : [],
                quality: [
                  {
                    name: title,
                    metrics: analyzePoolQuestions(questions),
                    meta,
                  },
                ],
              });
            }}
          />
        ) : (
          /* Paste Raw JSON Panel */
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#1B2434] bg-[#090D15] px-3 py-2 text-xs">
              <label className="flex items-center gap-2 text-[#94A3B8]">
                <span>{t.targetSubjectLabel}:</span>
                <select
                  value={importTargetCategory}
                  onChange={(e) => setImportTargetCategory(e.target.value)}
                  className="rounded border border-[#243247] bg-[#0D1320] px-2 py-1 text-xs text-[#E2E8F0] focus:border-[#38BDF8] focus:outline-none"
                >
                  <option value="__auto__">{t.autoFromJson}</option>
                  {categories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => void handlePasteFromClipboard()}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#38BDF8]/40 bg-[#0D1E2E] px-2.5 py-1 text-xs font-medium text-[#7DD3FC] transition-colors hover:border-[#38BDF8] hover:bg-[#12293F] hover:text-[#E0F2FE]"
              >
                <ClipboardPaste className="h-3.5 w-3.5" />
                {pool.length === 0 ? t.pasteAndImportBtn : t.pasteFromClipboardBtn}
              </button>
            </div>

            {clipboardNotice && (
              <p className="text-[11px] text-[#FBBF24]">{clipboardNotice}</p>
            )}

            <textarea
              ref={pasteTextareaRef}
              value={pasteText}
              onChange={(e) => {
                setPasteText(e.target.value);
                if (clipboardNotice) setClipboardNotice(null);
              }}
              rows={8}
              spellCheck={false}
              placeholder={t.pastePlaceholder}
              className="w-full rounded-lg border border-[#243247] bg-[#080C14] p-3 font-mono text-xs leading-relaxed text-[#E2E8F0] placeholder-[#475569] focus:border-[#38BDF8] focus:outline-none"
            />
            {looksLikeFollowUpBatch && activeDeckLabel && (
              <p className="text-[11px] font-medium text-[#34D399]">
                {t.followUpBatchHint(activeDeckLabel)}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[#64748B]">
                {t.pasteHint}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {pool.length > 0 && (
                  <button
                    type="button"
                    disabled={pasteText.trim().length === 0}
                    onClick={() => handlePasteImport('merge')}
                    className={`rounded-md px-3.5 py-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:border-[#1E293B] disabled:bg-[#111827] disabled:text-[#475569] ${
                      looksLikeFollowUpBatch
                        ? 'bg-[#38BDF8] text-[#071019] hover:bg-[#7DD3FC]'
                        : 'border border-[#243247] bg-[#111827] text-[#CBD5E1] hover:border-[#38BDF8]/50 hover:text-[#F8FAFC]'
                    }`}
                  >
                    {addToActiveLabel}
                  </button>
                )}
                <button
                  type="button"
                  disabled={pasteText.trim().length === 0}
                  onClick={() => handlePasteImport('isolated')}
                  className={`rounded-md px-4 py-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:bg-[#1E293B] disabled:text-[#64748B] ${
                    looksLikeFollowUpBatch
                      ? 'border border-[#243247] bg-[#111827] text-[#CBD5E1] hover:border-[#38BDF8]/50 hover:text-[#F8FAFC]'
                      : 'bg-[#38BDF8] text-[#071019] hover:bg-[#7DD3FC]'
                  }`}
                >
                  {t.importBtnIsolated}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Import Feedback Banner */}
        {statusNotice && (
          <div
            className={`rounded-lg border px-3.5 py-2.5 text-xs ${
              statusNotice.kind === 'success'
                ? 'border-[#10B981]/40 bg-[#0A1F1B] text-[#6EE7B7]'
                : statusNotice.kind === 'warning'
                  ? 'border-[#F59E0B]/40 bg-[#221A05] text-[#FCD34D]'
                  : 'border-[#EF4444]/40 bg-[#231016] text-[#FCA5A5]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <div className="flex items-center gap-2">
                {statusNotice.kind === 'success' ? (
                  <Check className="h-3.5 w-3.5 shrink-0" />
                ) : statusNotice.kind === 'warning' ? (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{statusNotice.title}</span>
              </div>
              {statusNotice.kind === 'error' && statusNotice.fixPrompt && (
                <button
                  type="button"
                  onClick={() => void handleCopyFixPrompt(statusNotice.fixPrompt!)}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[#EF4444]/40 bg-[#1A0C11] px-2 py-0.5 text-[11px] font-medium text-[#FCA5A5] transition-colors hover:border-[#EF4444]/70 hover:text-[#FEE2E2]"
                >
                  {copiedFixPrompt ? (
                    <>
                      <Check className="h-3 w-3 text-[#34D399]" />
                      <span className="text-[#34D399]">{t.copied}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>{t.copyFixPrompt}</span>
                    </>
                  )}
                </button>
              )}
              {statusNotice.kind === 'error' && statusNotice.rescue && (
                <button
                  type="button"
                  onClick={() =>
                    downloadRescueJson(statusNotice.rescue!.json, statusNotice.rescue!.filename)
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[#EF4444]/40 bg-[#1A0C11] px-2 py-0.5 text-[11px] font-medium text-[#FCA5A5] transition-colors hover:border-[#EF4444]/70 hover:text-[#FEE2E2]"
                >
                  <Download className="h-3 w-3" />
                  <span>{t.backupRescueDownloadBtn}</span>
                </button>
              )}
            </div>
            {statusNotice.quality?.map(({ name, metrics: m, meta }, i) => {
              const flags = getPoolQualityFlags(m);
              const warnings = getPoolQualityWarnings(m);
              const reportGate = checkDeckFeatureGate('bug_report', meta);
              const badgeClass = (warned: boolean) =>
                `inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 ${
                  warned
                    ? 'border-[#F59E0B]/40 bg-[#231A0B] text-[#FCD34D]'
                    : 'border-[#1B2434] bg-[#0B0F17] text-[#94A3B8]'
                }`;
              return (
                <div
                  key={`${name}-${i}`}
                  className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[#CBD5E1]"
                >
                  <span className="max-w-full break-all font-medium">{name}</span>
                  <span className={badgeClass(flags.lowTwins)}>
                    {flags.lowTwins ? '⚠ ' : ''}
                    {t.poolQualityTwins(m.twinCoveragePct)}
                  </span>
                  <span className={badgeClass(flags.lengthBias)}>
                    {flags.lengthBias ? '⚠ ' : ''}
                    {t.poolQualityLengthBias(m.lengthBiasedCount)}
                  </span>
                  <span className={badgeClass(flags.missingExplanations)}>
                    {flags.missingExplanations ? '⚠ ' : ''}
                    {t.poolQualityMissingExpl(m.missingExplanationCount, m.questionCount)}
                  </span>
                  <span className={badgeClass(false)}>
                    {t.poolQualityAvgTime(m.avgExpectedTimeSec)}
                  </span>
                  {warnings.length > 0 && reportGate.allowed && (
                    <a
                      href={buildPoolQualityReportUrl(name, m)}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={t.poolQualityReportHint}
                      className="inline-flex shrink-0 items-center gap-1 underline hover:text-[#F8FAFC]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      {t.poolQualityReport}
                    </a>
                  )}
                  {warnings.length > 0 && !reportGate.allowed && (
                    <span className="inline-flex shrink-0 items-center gap-1 text-[10px] text-[#94A3B8]">
                      <Lock className="h-2.5 w-2.5" />
                      {t.privateBugReportBlocked}
                    </span>
                  )}
                </div>
              );
            })}
            {statusNotice.details.length > 0 && (
              <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-[11px] text-[#CBD5E1]">
                {statusNotice.details.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Collapsible JSON Schema Reference */}
        <div className="rounded-lg border border-[#1B2434] bg-[#090D15]">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-[#CBD5E1]">
              <Code2 className="h-3.5 w-3.5 text-[#38BDF8]" />
              <span>{t.jsonFormatHeading}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowSchema((v) => !v)}
                aria-expanded={showSchema}
                className="inline-flex items-center gap-1 rounded border border-[#1E293B] px-2 py-0.5 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
              >
                {showSchema ? (
                  <ChevronUp className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
                <span>{showSchema ? t.hideFormatBtn : t.showFormatBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopySchema()}
                className="inline-flex items-center gap-1 rounded border border-[#1E293B] px-2 py-0.5 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
              >
                {copiedSchema ? (
                  <>
                    <Check className="h-3 w-3 text-[#34D399]" />
                    <span className="text-[#34D399]">{t.copied}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>{t.copyExample}</span>
                  </>
                )}
              </button>
            </div>
          </div>
          {showSchema && (
            <pre className="overflow-x-auto border-t border-[#1B2434] p-3.5 font-mono text-[11.5px] leading-5 text-[#CBD5E1]">
              {SAMPLE_SCHEMA_JSON}
            </pre>
          )}
        </div>

        {/* Copyable AI Authoring Prompt (options always visible; raw prompt collapsed by default) */}
        <div className="rounded-lg border border-[#1B2434] bg-[#090D15]">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-[#CBD5E1]">
              <Sparkles className="h-3.5 w-3.5 text-[#7DD3FC]" />
              <span>{t.aiPromptHeading}</span>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowPrompt((v) => !v)}
                aria-expanded={showPrompt}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#1E293B] px-2 py-0.5 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
              >
                {showPrompt ? (
                  <ChevronUp className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
                <span>{showPrompt ? t.hidePromptBtn : t.showPromptBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyFollowUp()}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#1E293B] px-2 py-0.5 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
              >
                {copiedFollowUp ? (
                  <>
                    <Check className="h-3 w-3 text-[#34D399]" />
                    <span className="text-[#34D399]">{t.copied}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>{t.copyFollowUpPrompt}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleCopyPrompt()}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#38BDF8]/40 bg-[#0E1E30] px-2.5 py-0.5 text-[11px] font-medium text-[#7DD3FC] transition-colors hover:border-[#38BDF8]/70 hover:bg-[#132942] hover:text-[#E0F2FE]"
              >
                {copiedPrompt ? (
                  <>
                    <Check className="h-3 w-3 text-[#34D399]" />
                    <span className="text-[#34D399]">{t.copied}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>{t.copyPrompt}</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Prompt customization controls — always visible by default */}
          <div className="border-t border-[#1B2434] px-3.5 py-3">
            {/* Idea #6: slider + numeric input (Anas #3). Odd values round
                up; the numeric input normalizes on blur/Enter only. */}
            <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <label className="flex items-center gap-2 text-[11px] font-medium text-[#94A3B8]">
                <span>{t.batchCountLabel}</span>
                <input
                  type="range"
                  min={BATCH_COUNT_MIN}
                  max={BATCH_COUNT_MAX}
                  step={BATCH_COUNT_STEP}
                  value={batchCount}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setBatchCount(v);
                    setBatchCountInput(String(v));
                  }}
                  className="h-1.5 w-32 cursor-pointer rounded-full accent-[#38BDF8]"
                  aria-label={t.batchCountLabel}
                />
                <input
                  type="number"
                  min={BATCH_COUNT_MIN}
                  max={BATCH_COUNT_MAX}
                  value={batchCountInput}
                  onChange={(e) => setBatchCountInput(e.target.value)}
                  onBlur={commitBatchCountInput}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitBatchCountInput();
                  }}
                  className="w-14 rounded border border-[#1E293B] bg-[#070B12] px-1.5 py-0.5 text-center font-mono text-[11px] text-[#E2E8F0] focus:border-[#38BDF8]/60 focus:outline-none"
                  aria-label={t.batchCountLabel}
                />
              </label>
              <span className="text-[11px] text-[#64748B]">
                {t.batchCountSummary(batchCount, batchValues)}
              </span>
            </div>
            {batchCount > BATCH_TRUNCATION_HINT_ABOVE && (
              <p className="mb-2 text-[11px] text-[#FBBF24]">
                {t.batchCountTruncationHint}
              </p>
            )}
            {/* Idea #10: Modular prompt toggles + approximate token estimate */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  {
                    key: 'pastPaperMode',
                    label: t.promptOptPastPaper,
                    checked: promptOptions.pastPaperMode,
                    disabled: false,
                  },
                  {
                    key: 'includeTwins',
                    label: t.promptOptTwins,
                    checked: !promptOptions.pastPaperMode && promptOptions.includeTwins,
                    disabled: promptOptions.pastPaperMode,
                  },
                  {
                    key: 'includeEstimatedTime',
                    label: t.promptOptEstTime,
                    checked: promptOptions.includeEstimatedTime,
                    disabled: false,
                  },
                  {
                    key: 'includeGlossary',
                    label: t.promptOptGlossary,
                    checked: promptOptions.includeGlossary,
                    disabled: false,
                  },
                  {
                    key: 'includeHints',
                    label: t.promptOptHints,
                    checked: promptOptions.includeHints,
                    disabled: false,
                  },
                  {
                    key: 'includeOptionExplanations',
                    label: t.promptOptOptionExpl,
                    checked: promptOptions.includeOptionExplanations,
                    disabled: false,
                  },
                  {
                    key: 'includeChapterNotes',
                    label: t.promptOptChapterNotes,
                    checked: promptOptions.includeChapterNotes,
                    disabled: false,
                  },
                ] as const
              ).map((opt) => (
                <label
                  key={opt.key}
                  className={`inline-flex select-none items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                    opt.disabled
                      ? 'cursor-not-allowed border-[#1B2434] bg-[#090D15] text-[#475569]'
                      : opt.checked
                        ? 'cursor-pointer border-[#38BDF8]/40 bg-[#0D2136] text-[#BAE6FD]'
                        : 'cursor-pointer border-[#1E293B] bg-[#0B101A] text-[#94A3B8] hover:border-[#334155]'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={opt.checked}
                    disabled={opt.disabled}
                    onChange={(e) =>
                      setPromptOptions((prev) => ({
                        ...prev,
                        [opt.key]: e.target.checked,
                      }))
                    }
                    className="h-3 w-3 rounded accent-[#38BDF8]"
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
              <span
                className="ml-auto font-mono text-[10px] text-[#64748B]"
                title={t.promptTokenEstimateHint}
              >
                {t.promptTokenEstimate(
                  promptTokenEstimate.inputTokens,
                  promptTokenEstimate.outputTokens
                )}
              </span>
            </div>

            {showPrompt && (
              <div className="mt-3 border-t border-[#1B2434] pt-2.5">
                <p className="mb-2 text-[11px] leading-relaxed text-[#94A3B8]">
                  {t.aiPromptDesc}
                </p>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-[#1B2434] bg-[#070B12] p-3 font-mono text-[11px] leading-5 text-[#CBD5E1]">
                  {authoringPrompt}
                </pre>
              </div>
            )}
          </div>
        </div>

        {/* Active Pool Breakdown & Management Controls */}
        {pool.length > 0 && (
          <div className="space-y-4 border-t border-[#1B2434] pt-4">
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-[#94A3B8]">
                  {t.activePoolHeading(pool.length, topicBreakdown.length)}
                </span>
                {sources.length > 0 && (
                  <span className="font-mono text-[11px] text-[#64748B]">
                    {t.importsMerged(sources.length)}
                  </span>
                )}
              </div>

              <div className="max-h-48 overflow-y-auto rounded-lg border border-[#1B2434] bg-[#090D15]">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#1B2434] text-[11px] text-[#64748B]">
                    <tr>
                      <th className="px-3 py-2 font-medium">{t.colTopic}</th>
                      <th className="px-2 py-2 text-right font-medium">{t.colQs}</th>
                      <th className="px-2 py-2 text-right font-medium">{t.colConcepts}</th>
                      <th className="px-2 py-2 text-right font-medium">{t.colUnseen}</th>
                      <th className="px-3 py-2 text-right font-medium">{t.colDifficulty}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#141C2B] font-mono tabular-nums">
                    {topicBreakdown.map((row) => {
                      const diff = getDifficultyBadge(row.elo, t);
                      return (
                        <tr key={row.topic} className="text-[#CBD5E1]">
                          <td className="px-3 py-1.5 font-sans font-medium text-[#E2E8F0]">
                            {row.topic}
                          </td>
                          <td className="px-2 py-1.5 text-right">{row.total}</td>
                          <td className="px-2 py-1.5 text-right text-[#94A3B8]">{row.concepts}</td>
                          <td className="px-2 py-1.5 text-right text-[#7DD3FC]">{row.unseen}</td>
                          <td className="px-3 py-1.5 text-right">
                            <span className="inline-flex items-center justify-end gap-1.5">
                              <span
                                className={`rounded border px-1.5 py-0.5 font-sans text-[10px] font-semibold ${diff.classes}`}
                              >
                                {diff.label}
                              </span>
                              <span className="text-[10px] text-[#64748B]">{row.elo}</span>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Clear Progress & Clear Pool Buttons (safe 2-click inline confirmation) */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                {onExportBackup && (
                  <button
                    type="button"
                    onClick={() => {
                      // Reviewer 2026-12-24: clear any stale notice FIRST so
                      // a clean export never leaves an old warning on screen.
                      setStatusNotice(null);
                      const notice = buildExportWarningNotice(
                        onExportBackup(),
                        t.backupExportWarnTitle
                      );
                      if (notice) setStatusNotice(notice);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#7DD3FC]"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{t.exportBackupBtn}</span>
                  </button>
                )}
                {onImportBackup && (
                  <>
                    <input
                      ref={backupInputRef}
                      type="file"
                      accept=".json,application/json"
                      className="hidden"
                      onChange={(e) => void handleBackupFile(e)}
                    />
                    <button
                      type="button"
                      onClick={() => backupInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#7DD3FC]"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      <span>{t.importBackupBtn}</span>
                    </button>
                  </>
                )}
                {confirmAction === 'progress' ? (
                  <div className="inline-flex items-center gap-1.5 rounded-md border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-2.5 py-1.5 text-xs">
                    <span className="text-[#FDE68A]">{t.resetConfirmText}</span>
                    <button
                      type="button"
                      onClick={() => {
                        onClearProgress();
                        setConfirmAction(null);
                        setStatusNotice({
                          kind: 'success',
                          title: t.progressClearedMsg,
                          details: [],
                        });
                      }}
                      className="rounded bg-[#F59E0B] px-2 py-0.5 font-semibold text-[#0B0F17] hover:bg-[#FBBF24]"
                    >
                      {t.confirm}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmAction(null)}
                      className="px-1 text-[#94A3B8] hover:text-[#F8FAFC]"
                    >
                      {t.cancel}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmAction('progress')}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#F59E0B]/50 hover:text-[#FDE68A]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{t.clearProgress}</span>
                  </button>
                )}

                {confirmAction === 'pool' ? (
                  <div className="inline-flex items-center gap-1.5 rounded-md border border-[#EF4444]/50 bg-[#EF4444]/10 px-2.5 py-1.5 text-xs">
                    <span className="text-[#FCA5A5]">{t.deletePoolConfirmText}</span>
                    <button
                      type="button"
                      onClick={() => {
                        onClearPool();
                        setConfirmAction(null);
                        setStatusNotice(null);
                      }}
                      className="rounded bg-[#EF4444] px-2 py-0.5 font-semibold text-[#F8FAFC] hover:bg-[#F87171]"
                    >
                      {t.deleteBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmAction(null)}
                      className="px-1 text-[#94A3B8] hover:text-[#F8FAFC]"
                    >
                      {t.cancel}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmAction('pool')}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#EF4444]/50 hover:text-[#FCA5A5]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t.clearPool}</span>
                  </button>
                )}
              </div>

              {mode === 'modal' && (
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-md bg-[#E2E8F0] px-4 py-1.5 text-xs font-semibold text-[#0B0F17] transition-colors hover:bg-[#F8FAFC]"
                >
                  {t.resumeQuiz}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Idea #7: restore confirmation dialog (v2 replaces everything;
            v1/bare replaces progress + merges the notebook). Fixed overlay
            rendered above the panel content. */}
        {backupConfirm && onBackupConfirm && (
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
            role="dialog"
            aria-modal="true"
            aria-label={t.backupConfirmTitle}
          >
            <div className="w-full max-w-md rounded-xl border border-[#F59E0B]/40 bg-[#0D131F] p-4 shadow-2xl">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F59E0B]" />
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-[#F8FAFC]">
                    {t.backupConfirmTitle}
                  </h3>
                  <p className="mt-1.5 text-xs leading-relaxed text-[#CBD5E1]">
                    {backupConfirm.kind === 'v2'
                      ? t.backupConfirmV2Line(
                          backupConfirm.dateLabel,
                          backupConfirm.decks,
                          backupConfirm.mistakes
                        )
                      : t.backupConfirmV1Line(backupConfirm.dateLabel)}
                  </p>
                  <p className="mt-2 text-[11px] leading-relaxed text-[#94A3B8]">
                    {t.backupConfirmCloseTabs}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[#94A3B8]">
                    {t.backupConfirmExportFirst}
                  </p>
                </div>
              </div>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => onBackupConfirm(false)}
                  className="rounded-md border border-[#243247] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#7DD3FC]"
                >
                  {t.backupCancelBtn}
                </button>
                <button
                  type="button"
                  onClick={() => onBackupConfirm(true)}
                  className="rounded-md bg-[#EF4444] px-3 py-1.5 text-xs font-semibold text-[#F8FAFC] transition-colors hover:bg-[#F87171]"
                >
                  {t.backupConfirmBtn}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  if (mode === 'inline') {
    return (
      <div className="mx-auto w-full max-w-2xl rounded-xl border border-[#1B2434] bg-[#0D131F] shadow-xl">
        {panelContent}
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Question Pool Manager"
      onClick={onClose}
    >
      <div
        className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#1E293B] bg-[#0D131F] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {panelContent}
      </div>
    </div>
  );
}
