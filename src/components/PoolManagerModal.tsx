import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  Check,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileJson,
  FolderPlus,
  Globe,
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
    category?: string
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
    category?: string
  ) => {
    storageWarning?: string;
  };
  onDeleteSavedDeck: (deckId: string) => void;
  onClearProgress: () => void;
  onClearPool: () => void;
  onExportBackup?: () => void;
  onImportBackup?: (rawJson: string) => boolean;
  categories?: string[];
  deckProgressSummaries?: Record<string, DeckProgressSummary>;
  onAddCategory?: (name: string) => void;
  onDeleteCategory?: (name: string) => void;
  onAssignDeckCategory?: (deckId: string, category: string | undefined) => void;
  lang: Lang;
  storageWarning?: string | null;
}

const FOLLOW_UP_PROMPT_EN =
  'Generate the next batch on remaining concepts only. Increment the batch prefix, keep the same category and topic spellings, and return a new complete JSON object only.';

const FOLLOW_UP_PROMPT_FR =
  'Génère le lot suivant uniquement sur les notions restantes. Incrémente le préfixe du lot, conserve la matière et l’orthographe des thèmes, et renvoie uniquement un nouvel objet JSON complet.';

/**
 * Dynamic copyable authoring prompt. Injects the student's existing subject
 * categories so any LLM (ChatGPT, Gemini, Claude, Qwen, ...) tags the JSON
 * with `"category"`, generates real conceptual twins, fills `chapterNotes`,
 * and avoids truncation by targeting 10 questions (5 pairs) per batch.
 */
function buildAuthoringPrompt(lang: Lang, categories: string[]): string {
  const catList = categories.map((name) => JSON.stringify(name)).join(', ');

  const categoryLine =
    lang === 'fr'
      ? categories.length > 0
        ? `"category" : reprends à l’identique une matière de [${catList}] si elle convient ; sinon, propose un nom de matière court.`
        : '"category" : déduis du cours un nom de matière court et général, pas un titre de chapitre.'
      : categories.length > 0
        ? `"category": copy an exact subject name from [${catList}] if one fits; otherwise propose a short new subject name.`
        : '"category": infer a short, broad subject name from the notes, not a chapter title.';

  if (lang === 'fr') {
    return `À partir du seul cours fourni, rédige en français des QCM de niveau examen. Tu peux inventer des exemples si le cours permet d’en déduire les réponses. Écarte les points ambigus ou insuffisamment documentés.

Renvoie UNIQUEMENT un objet JSON brut valide, sans bloc Markdown ni commentaire :
{"category":"...","chapterNotes":{"Thème":["..."]},"questions":[...]}
${categoryLine}

LOT
Vise 10 questions : 5 paires sur des notions importantes et distinctes. S’il en reste moins, fournis moins de paires, toujours complètes. S’il n’en reste aucune, conserve category et renvoie chapterNotes et questions vides ({} et []).
Dans chaque paire, teste la même règle précise à difficulté comparable. Change le contexte et la tâche (ex. : prédire un résultat puis diagnostiquer une erreur), pas seulement la formulation, les noms ou les nombres. Chaque question doit se comprendre seule.
Utilise des thèmes larges et stables (vise 5 à 8 pour l’ensemble du cours, pas par lot). Pour chaque thème du lot, ajoute 1 à 3 points clés dans chapterNotes en reprenant exactement la valeur de topic comme clé. Aucune autre clé dans chapterNotes.

CHAMPS OBLIGATOIRES DE CHAQUE QUESTION
- conceptId : identifiant commun en minuscules avec traits d’union, ex. b01-borne-boucle. id : ajoute -a ou -b au conceptId. Un conceptId par paire, sans réutilisation.
- topic : identique pour les deux questions de la paire.
- elo : entier. Vise 1 paire facile (850–1074, restitution), 3 moyennes (1075–1259, application ou comparaison), 1 difficile (1260–1550, suivi d’exécution ou raisonnement en plusieurs étapes). Évalue le raisonnement, pas la présence de code.
- question : consigne claire avec toutes les hypothèses utiles. codeSnippet : code ou texte de terminal brut si nécessaire, sinon null.
- options : exactement 4 chaînes distinctes et plausibles, de longueur et de formulation comparables. Chaque distracteur correspond à une erreur précise. Les choix sont mélangés : aucune référence aux positions, aux lettres ou aux autres choix, même dans les explications. Pas de « toutes/aucune des réponses ci-dessus ».
- correctIndices : tous les indices corrects et eux seuls, entiers distincts de 0 à 3 dans l’ordre initial. isMultiSelect : true si au moins 2 réponses sont justes, false sinon. Si plusieurs réponses sont justes, précise « Cochez toutes les réponses correctes. »
- hint : une courte question qui guide sans révéler la réponse ni les choix à éliminer.
- explanation : le raisonnement décisif en 1 ou 2 phrases.
- optionExplanations : exactement 4 chaînes courtes dans l’ordre de options, chacune justifiant le choix ou expliquant l’erreur précise.

Dans question, options, hint, explanation et optionExplanations, entoure les identifiants, options de commande et commandes de simples accents graves (\`code\`). Aucun balisage Markdown dans codeSnippet.

Pour tout nouveau lot dans cette conversation, incrémente b01 → b02 → b03, conserve category et l’orthographe des thèmes existants, et ne traite que des notions encore non évaluées. Ne réutilise aucun identifiant antérieur et ne renomme pas une ancienne notion pour la faire passer pour nouvelle. Renvoie uniquement le nouveau lot sous forme d’objet complet.

Avant de répondre, résous chaque question en silence. Vérifie la concordance des indices, des choix et des explications, les paires, les clés de chapterNotes et l’échappement JSON (\\n pour les sauts de ligne, \\" pour les guillemets, \\\\ pour les barres obliques inverses dans les chaînes).`;
  }

  return `Using only the supplied course notes, write exam-style MCQs in English. You may invent examples whose answers follow from the notes. Skip ambiguous or unsupported material.

Return ONE valid raw JSON object only, without fences or commentary:
{"category":"...","chapterNotes":{"Topic":["..."]},"questions":[...]}
${categoryLine}

BATCH
Target 10 questions: 5 pairs on distinct, important concepts. If fewer remain, return fewer complete pairs. If none remain, keep category and return empty chapterNotes and questions ({} and []).
Within each pair, test the same precise rule at comparable difficulty. Change the scenario and reasoning task (e.g. predict a result vs diagnose an error), not just wording, names or numbers. Each question must stand alone.
Use stable, broad topic names (aim for 5–8 across the course, not per batch). For every topic used here, include 1–3 short recap bullets in chapterNotes under the exact topic string. No other keys in chapterNotes.

EVERY QUESTION MUST HAVE THESE FIELDS
- conceptId: shared lowercase slug like b01-loop-boundary. id: append -a or -b to conceptId. Use each conceptId for exactly one pair.
- topic: same for both twins.
- elo: integer. Aim for 1 easy pair (850–1074, recall), 3 medium (1075–1259, application or comparison), 1 hard (1260–1550, tracing or multi-step reasoning). Rate the reasoning, not the presence of code.
- question: clear task with all necessary assumptions. codeSnippet: raw code or terminal text if needed, otherwise null.
- options: exactly 4 distinct, plausible, similarly sized strings with parallel wording. Base each distractor on a specific mistake. Options shuffle: never refer to positions, letters, other options or “all/none of the above”, even in feedback.
- correctIndices: all and only correct positions, unique integers 0–3 in original order. isMultiSelect: true for 2+ correct, false otherwise. For multiple answers, say “Select all that apply.”
- hint: one short guiding question that reveals neither the answer nor which options to eliminate.
- explanation: 1–2 sentences showing the decisive reasoning.
- optionExplanations: exactly 4 short strings in options order, each explaining why that choice works or the specific error behind it.

Use single backticks for inline identifiers, flags and commands in question, options, hint, explanation and optionExplanations. No Markdown fences in codeSnippet.

For another batch in this chat, increment b01 → b02 → b03, keep category and existing topic spellings, and cover only untested concepts. Never reuse earlier IDs or rename an old concept to count it as new. Return only the new batch as a complete object.

Before replying, silently solve each item, check indices against options and feedback, verify pairs and recap keys, and check JSON escaping (\\n for line breaks, \\" for quotes, \\\\ for backslashes inside strings).`;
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
  categories = [],
  deckProgressSummaries = {},
  onAddCategory,
  onDeleteCategory,
  onAssignDeckCategory,
  lang,
  storageWarning = null,
}: PoolManagerModalProps) {
  const t = UI_TEXT[lang];
  const authoringPrompt = useMemo(
    () => buildAuthoringPrompt(lang, categories),
    [lang, categories]
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const [activeTab, setActiveTab] = useState<'community' | 'saved' | 'upload' | 'paste'>(
    savedDecks.length > 0 ? 'saved' : 'community'
  );
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('__all__');
  const [newCategoryInput, setNewCategoryInput] = useState('');
  const [importTargetCategory, setImportTargetCategory] = useState<string>('__auto__');
  const [importMode, setImportMode] = useState<'isolated' | 'merge'>('isolated');
  const [communityPools, setCommunityPools] = useState<CommunityPoolMeta[]>([]);
  const [communityLoading, setCommunityLoading] = useState<boolean>(false);
  const [busyCommunityId, setBusyCommunityId] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState('');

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
    kind: 'success' | 'error';
    title: string;
    details: string[];
  } | null>(null);
  const [showSchema, setShowSchema] = useState(false);
  const [copiedSchema, setCopiedSchema] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedFollowUp, setCopiedFollowUp] = useState(false);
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

  const handleAddSubjectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newCategoryInput.trim();
    if (!trimmed || !onAddCategory) return;
    onAddCategory(trimmed);
    setNewCategoryInput('');
  };

  if (mode === 'modal' && !isOpen) return null;

  const handleFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    let totalAdded = 0;
    let totalUpdated = 0;
    let lastRoutedCategory: string | undefined;
    const allErrors: string[] = [];
    let storageWarning: string | undefined;

    for (const file of files) {
      if (!file.name.toLowerCase().endsWith('.json') && file.type !== 'application/json') {
        allErrors.push(`${file.name}: skipped (not a .json file).`);
        continue;
      }

      try {
        const text = await file.text();
        const parsed = parseQuestionsJson(text);
        if (parsed.errors.length > 0) {
          allErrors.push(
            ...parsed.errors.slice(0, 5).map((e) => `${file.name} — ${e}`)
          );
          if (parsed.errors.length > 5) {
            allErrors.push(`${file.name} — ...and ${parsed.errors.length - 5} more issues.`);
          }
        }

        if (parsed.questions.length > 0) {
          const resolvedCategory =
            importTargetCategory !== '__auto__'
              ? importTargetCategory
              : resolveMatchingCategory(parsed.category, categories);
          if (resolvedCategory) lastRoutedCategory = resolvedCategory;

          if (importMode === 'isolated' || pool.length === 0) {
            const res = onLoadDeck(
              parsed.questions,
              file.name,
              true,
              undefined,
              parsed.chapterNotes,
              resolvedCategory
            );
            totalAdded += parsed.questions.length;
            if (res.storageWarning) storageWarning = res.storageWarning;
          } else {
            const res = onImportQuestions(
              parsed.questions,
              file.name,
              true,
              parsed.chapterNotes,
              resolvedCategory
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
      setStatusNotice({
        kind: 'success',
        title: t.mergedSuccess(totalAdded, totalUpdated),
        details,
      });
    } else {
      setShowSchema(true);
      setStatusNotice({
        kind: 'error',
        title: t.importFailedTitle,
        details: [t.jsonFormatReminder, ...allErrors],
      });
    }
  };

  const handlePasteImport = () => {
    const parsed = parseQuestionsJson(pasteText);
    if (parsed.questions.length === 0) {
      setShowSchema(true);
      setStatusNotice({
        kind: 'error',
        title: t.pasteFailedTitle,
        details: [t.jsonFormatReminder, ...parsed.errors.slice(0, 6)],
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

    if (importMode === 'isolated' || pool.length === 0) {
      const res = onLoadDeck(
        parsed.questions,
        label,
        true,
        undefined,
        parsed.chapterNotes,
        resolvedCategory
      );
      if (res.storageWarning) details.push(res.storageWarning);
      if (parsed.errors.length > 0) details.push(...parsed.errors.slice(0, 5));
      setStatusNotice({
        kind: 'success',
        title: t.loadedPoolSuccess(label, parsed.questions.length),
        details,
      });
    } else {
      const res = onImportQuestions(
        parsed.questions,
        label,
        true,
        parsed.chapterNotes,
        resolvedCategory
      );
      if (res.storageWarning) details.push(res.storageWarning);
      if (parsed.errors.length > 0) details.push(...parsed.errors.slice(0, 5));
      setStatusNotice({
        kind: 'success',
        title: t.mergedSuccess(res.added, res.updated),
        details,
      });
    }
    setPasteText('');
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
        lang === 'fr' ? FOLLOW_UP_PROMPT_FR : FOLLOW_UP_PROMPT_EN
      );
      setCopiedFollowUp(true);
      setTimeout(() => setCopiedFollowUp(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !onImportBackup) return;
    try {
      const text = await file.text();
      const ok = onImportBackup(text);
      setStatusNotice({
        kind: ok ? 'success' : 'error',
        title: ok ? t.backupRestoredMsg : t.backupInvalidMsg,
        details: [],
      });
    } catch {
      setStatusNotice({ kind: 'error', title: t.backupInvalidMsg, details: [] });
    } finally {
      if (backupInputRef.current) backupInputRef.current.value = '';
    }
  };

  const handleCommunitySelect = async (
    item: CommunityPoolMeta,
    action: 'load' | 'merge'
  ) => {
    setBusyCommunityId(item.id);
    try {
      const resolvedFile = item.file.startsWith('http')
        ? item.file
        : `${import.meta.env.BASE_URL}${item.file.replace(/^\/+/, '')}`;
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
      if (action === 'load') {
        const resLoad = onLoadDeck(parsed.questions, item.name, true, undefined, parsed.chapterNotes);
        setStatusNotice({
          kind: 'success',
          title: t.loadedPoolSuccess(item.name, parsed.questions.length),
          details: resLoad.storageWarning ? [resLoad.storageWarning] : [],
        });
      } else {
        const resMerge = onImportQuestions(parsed.questions, item.name, true, parsed.chapterNotes);
        setStatusNotice({
          kind: 'success',
          title: t.mergedSuccess(resMerge.added, resMerge.updated),
          details: resMerge.storageWarning ? [resMerge.storageWarning] : [],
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
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#1B2434] bg-[#090D15] p-1 sm:grid-cols-4">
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
                            {progSummary && progSummary.answered > 0 && (
                              <span className="font-mono text-[10.5px] text-[#94A3B8] tabular-nums">
                                {t.deckProgressBadge(
                                  progSummary.avgElo,
                                  progSummary.answered,
                                  progSummary.accuracyPct
                                )}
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
                              const res = onLoadDeck(
                                deck.questions,
                                deck.name,
                                false,
                                deck.id,
                                deck.chapterNotes,
                                deck.category
                              );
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
                                  deck.category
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
            {/* Subject routing + Elo isolation controls */}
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
              {pool.length > 0 && (
                <div className="flex items-center gap-1 rounded border border-[#1E293B] bg-[#0D1320] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setImportMode('isolated')}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      importMode === 'isolated'
                        ? 'bg-[#172133] text-[#7DD3FC]'
                        : 'text-[#64748B] hover:text-[#CBD5E1]'
                    }`}
                  >
                    {t.importIsolatedLabel}
                  </button>
                  <button
                    type="button"
                    onClick={() => setImportMode('merge')}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      importMode === 'merge'
                        ? 'bg-[#172133] text-[#7DD3FC]'
                        : 'text-[#64748B] hover:text-[#CBD5E1]'
                    }`}
                  >
                    {t.importMergeLabel}
                  </button>
                </div>
              )}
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
              <div className="mt-4">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-md bg-[#38BDF8] px-4 py-2 text-xs font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC]"
                >
                  {t.chooseFilesBtn}
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) void handleFiles(e.target.files);
                }}
              />
            </div>
          </div>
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
              {pool.length > 0 && (
                <div className="flex items-center gap-1 rounded border border-[#1E293B] bg-[#0D1320] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setImportMode('isolated')}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      importMode === 'isolated'
                        ? 'bg-[#172133] text-[#7DD3FC]'
                        : 'text-[#64748B] hover:text-[#CBD5E1]'
                    }`}
                  >
                    {t.importIsolatedLabel}
                  </button>
                  <button
                    type="button"
                    onClick={() => setImportMode('merge')}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      importMode === 'merge'
                        ? 'bg-[#172133] text-[#7DD3FC]'
                        : 'text-[#64748B] hover:text-[#CBD5E1]'
                    }`}
                  >
                    {t.importMergeLabel}
                  </button>
                </div>
              )}
            </div>

            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              rows={8}
              spellCheck={false}
              placeholder={t.pastePlaceholder}
              className="w-full rounded-lg border border-[#243247] bg-[#080C14] p-3 font-mono text-xs leading-relaxed text-[#E2E8F0] placeholder-[#475569] focus:border-[#38BDF8] focus:outline-none"
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] text-[#64748B]">
                {t.pasteHint}
              </span>
              <button
                type="button"
                disabled={pasteText.trim().length === 0}
                onClick={handlePasteImport}
                className="rounded-md bg-[#38BDF8] px-4 py-2 text-xs font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC] disabled:cursor-not-allowed disabled:bg-[#1E293B] disabled:text-[#64748B]"
              >
                {importMode === 'isolated' || pool.length === 0
                  ? t.importBtnIsolated
                  : t.mergeBtn}
              </button>
            </div>
          </div>
        )}

        {/* Import Feedback Banner */}
        {statusNotice && (
          <div
            className={`rounded-lg border px-3.5 py-2.5 text-xs ${
              statusNotice.kind === 'success'
                ? 'border-[#10B981]/40 bg-[#0A1F1B] text-[#6EE7B7]'
                : 'border-[#EF4444]/40 bg-[#231016] text-[#FCA5A5]'
            }`}
          >
            <div className="flex items-center gap-2 font-semibold">
              {statusNotice.kind === 'success' ? (
                <Check className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{statusNotice.title}</span>
            </div>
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
          <div className="flex items-center justify-between px-3.5 py-2">
            <button
              type="button"
              onClick={() => setShowSchema((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#94A3B8] hover:text-[#E2E8F0]"
            >
              <Code2 className="h-3.5 w-3.5 text-[#38BDF8]" />
              <span>{showSchema ? t.hideSchema : t.viewSchema}</span>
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
          {showSchema && (
            <pre className="overflow-x-auto border-t border-[#1B2434] p-3.5 font-mono text-[11.5px] leading-5 text-[#CBD5E1]">
              {SAMPLE_SCHEMA_JSON}
            </pre>
          )}
        </div>

        {/* Copyable AI Authoring Prompt (hints + per-option trap notes, zero API) */}
        <div className="rounded-lg border border-[#1B2434] bg-[#090D15]">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2">
            <button
              type="button"
              onClick={() => setShowPrompt((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#94A3B8] hover:text-[#E2E8F0]"
            >
              <Sparkles className="h-3.5 w-3.5 text-[#7DD3FC]" />
              <span>{t.aiPromptHeading}</span>
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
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
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#1E293B] px-2 py-0.5 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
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
          {showPrompt && (
            <div className="border-t border-[#1B2434] p-3.5">
              <p className="mb-2.5 text-[11px] leading-relaxed text-[#94A3B8]">
                {t.aiPromptDesc}
              </p>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-[#1B2434] bg-[#070B12] p-3 font-mono text-[11px] leading-5 text-[#CBD5E1]">
                {authoringPrompt}
              </pre>
            </div>
          )}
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
                    onClick={onExportBackup}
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
