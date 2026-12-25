/**
 * Idea #15: Pure study-export utilities — Anki TSV flashcards + printable
 * weak-concepts pre-exam cheat sheet.
 *
 * Pure module: no DOM access, no localStorage, no EAP/FSRS side effects.
 * Every dynamic string is strictly escaped for TSV or HTML output.
 */

import { questionKey, type MistakeStore } from '../engine/mistakeNotebook';
import type { ExamReadinessPrediction } from '../engine/psychometrics';
import type { PoolQuestion, UserProgress } from '../types/quiz';
import type { Lang } from './i18n';

export interface AnkiExportOptions {
  lang: Lang;
  /** Include Anki 2.1.54+ `#separator:tab` / `#html:true` metadata headers. Default: true. */
  includeHeaders?: boolean;
  /** Include hint on the front of the card if present. Default: false. */
  includeHint?: boolean;
  /** Extra space-safe Anki tags appended to every exported note. */
  extraTags?: string[];
  /** Question keys that are unresolved mistakes (adds `mistake` tag). */
  mistakeKeys?: ReadonlySet<string>;
}

export interface WeakExportSelection {
  questions: PoolQuestion[];
  mode: 'weak' | 'all';
  mistakeKeys: Set<string>;
}

export interface CheatSheetParams {
  pool: PoolQuestion[];
  progress: UserProgress;
  mistakeStore?: MistakeStore;
  chapterNotes?: Record<string, string[]>;
  examPrediction?: ExamReadinessPrediction;
  lang: Lang;
  title: string;
  generatedAt?: Date;
  maxQuestions?: number;
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Strictly escape untrusted text for safe HTML interpolation. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Normalize a free-form string into an Anki-safe tag token (no whitespace,
 * ASCII-friendly slug with preserved letters/digits/hyphens/underscores).
 */
export function sanitizeAnkiTag(raw: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return normalized || 'general';
}

function difficultyTag(elo: number): string {
  if (elo < 1075) return 'tier::easy';
  if (elo < 1260) return 'tier::medium';
  return 'tier::hard';
}

/**
 * Convert raw text into a single-line HTML snippet safe inside a TSV cell:
 * escapes HTML, normalizes line endings, converts newlines to `<br>`, and
 * replaces literal tabs with spaces so TSV columns can never shift.
 */
function toTsvHtmlCell(raw: string): string {
  return escapeHtml(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/\n/g, '<br>');
}

/**
 * Select weak / priority questions from a pool for targeted Anki export or
 * pre-exam review:
 *   1. Unresolved entries in the permanent mistake notebook (highest missCount first)
 *   2. Questions currently scheduled in `progress.retryQueue`
 *   3. Questions whose concept has FSRS lapses > 0 or mastery < 0.65
 *
 * If the student has no weak items yet, falls back to the entire pool with
 * `mode: 'all'` so the export button is always useful on day 1.
 */
export function selectWeakQuestionsForExport(
  pool: PoolQuestion[],
  progress: UserProgress,
  mistakeStore?: MistakeStore
): WeakExportSelection {
  const unresolvedByKey = new Map<string, number>();
  if (mistakeStore) {
    for (const entry of mistakeStore.entries) {
      if (entry.resolvedAtMs === undefined) {
        unresolvedByKey.set(entry.questionKey, entry.missCount);
      }
    }
  }

  const retryConceptIds = new Set(progress.retryQueue.map((r) => r.conceptId));
  const retryQuestionIds = new Set(progress.retryQueue.map((r) => r.missedQuestionId));

  const scored: Array<{ q: PoolQuestion; score: number; isMistake: boolean }> = [];
  const mistakeKeys = new Set<string>();

  for (const q of pool) {
    const qKey = questionKey(q.question, q.options, q.codeSnippet ?? undefined);
    const missCount = unresolvedByKey.get(qKey) ?? 0;
    const isMistake = missCount > 0;
    if (isMistake) mistakeKeys.add(qKey);

    const inRetry = retryQuestionIds.has(q.id) || retryConceptIds.has(q.conceptId);
    const conceptState = progress.conceptStats[q.conceptId];
    const isPriority = conceptState?.status === 'priority_review';
    const isNeedsReview = conceptState?.status === 'needs_review';
    const consecFailures = conceptState?.consecutiveFailures ?? 0;
    const lowMastery =
      conceptState !== undefined &&
      conceptState.attempts > 0 &&
      (conceptState.correct / conceptState.attempts < 0.7 ||
        (conceptState.fsrsDifficulty ?? 5) >= 6.5);

    const score =
      missCount * 100 +
      (isPriority ? 60 : isNeedsReview ? 35 : 0) +
      (inRetry ? 40 : 0) +
      consecFailures * 15 +
      (lowMastery ? 10 : 0);

    if (score > 0) {
      scored.push({ q, score, isMistake });
    }
  }

  if (scored.length === 0) {
    return { questions: [...pool], mode: 'all', mistakeKeys };
  }

  scored.sort((a, b) => b.score - a.score || a.q.topic.localeCompare(b.q.topic));
  return {
    questions: scored.map((s) => s.q),
    mode: 'weak',
    mistakeKeys,
  };
}

/**
 * Build an Anki-ready UTF-8 TSV string (`Front\tBack\tTags`).
 * Every note occupies strictly one line with exactly 2 literal tab characters.
 */
export function buildAnkiTsv(
  questions: PoolQuestion[],
  options: AnkiExportOptions
): string {
  const {
    lang,
    includeHeaders = true,
    includeHint = false,
    extraTags = [],
    mistakeKeys,
  } = options;

  const lines: string[] = [];
  if (includeHeaders) {
    lines.push('#separator:tab');
    lines.push('#html:true');
    lines.push('#tags column:3');
  }

  const labelMulti = lang === 'fr' ? '[Choix multiple]' : '[Multi-select]';
  const labelHint = lang === 'fr' ? 'Indice' : 'Hint';
  const labelAnswer = lang === 'fr' ? 'Réponse' : 'Answer';
  const labelAnswers = lang === 'fr' ? 'Réponses' : 'Answers';
  const labelMnemonic = lang === 'fr' ? 'Mémo' : 'Memory hook';

  const cleanExtraTags = extraTags.map(sanitizeAnkiTag).filter(Boolean);

  for (const q of questions) {
    const frontParts: string[] = [];
    const headerBadge = q.isMultiSelect ? `<i>${labelMulti}</i> ` : '';
    frontParts.push(`<b>[${escapeHtml(q.topic)}]</b> ${headerBadge}${toTsvHtmlCell(q.question)}`);

    if (q.codeSnippet && q.codeSnippet.trim().length > 0) {
      frontParts.push(`<pre><code>${toTsvHtmlCell(q.codeSnippet)}</code></pre>`);
    }

    if (includeHint && q.hint && q.hint.trim().length > 0) {
      frontParts.push(`<i>${labelHint}: ${toTsvHtmlCell(q.hint)}</i>`);
    }

    const correctTexts = q.correctIndices
      .filter((idx) => idx >= 0 && idx < q.options.length)
      .map((idx) => q.options[idx]);

    const backParts: string[] = [];
    if (correctTexts.length === 1) {
      backParts.push(`<b>${labelAnswer}:</b> ${toTsvHtmlCell(correctTexts[0])}`);
    } else if (correctTexts.length > 1) {
      const items = correctTexts.map((txt) => `<li>${toTsvHtmlCell(txt)}</li>`).join('');
      backParts.push(`<b>${labelAnswers}:</b><ul>${items}</ul>`);
    }

    if (q.explanation && q.explanation.trim().length > 0) {
      backParts.push(toTsvHtmlCell(q.explanation));
    }

    if (typeof q.mnemonic === 'string' && q.mnemonic.trim().length > 0) {
      backParts.push(`<i><b>${labelMnemonic}:</b> ${toTsvHtmlCell(q.mnemonic.trim())}</i>`);
    }

    const tags = new Set<string>([
      'elo-drill',
      `topic::${sanitizeAnkiTag(q.topic)}`,
      difficultyTag(q.elo),
      ...cleanExtraTags,
    ]);

    if (mistakeKeys) {
      const qKey = questionKey(q.question, q.options, q.codeSnippet ?? undefined);
      if (mistakeKeys.has(qKey)) {
        tags.add('mistake');
      }
    }

    const frontCell = frontParts.join('<br><br>').replace(/[\t\r\n]/g, ' ');
    const backCell = backParts.join('<br><br>').replace(/[\t\r\n]/g, ' ');
    const tagCell = Array.from(tags).join(' ');

    lines.push(`${frontCell}\t${backCell}\t${tagCell}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Build a clean, self-contained, light-mode printable HTML cheat sheet
 * prioritizing weak/missed concepts alongside the deck's 60s chapter recaps.
 */
export function buildPrintableCheatSheetHtml(params: CheatSheetParams): string {
  const {
    pool,
    progress,
    mistakeStore,
    chapterNotes,
    examPrediction,
    lang,
    title,
    generatedAt = new Date(),
    maxQuestions = 24,
  } = params;

  const isFr = lang === 'fr';
  const dateStr = generatedAt.toISOString().slice(0, 10);
  const selection = selectWeakQuestionsForExport(pool, progress, mistakeStore);
  const items = selection.questions.slice(0, Math.max(1, maxQuestions));

  const safeTitle = escapeHtml(title || 'ELO Drill');
  const subtitle = isFr
    ? selection.mode === 'weak'
      ? `Fiche de révision ciblée (${items.length} notions prioritaires)`
      : `Fiche de synthèse du deck (${items.length} notions clés)`
    : selection.mode === 'weak'
      ? `Targeted Exam Cheat Sheet (${items.length} priority items)`
      : `Deck Revision Cheat Sheet (${items.length} key items)`;

  const examBadge =
    examPrediction && examPrediction.evidenceQuality !== 'insufficient'
      ? isFr
        ? `Note estimée (3PL-IRT) : ${examPrediction.expectedGrade20.toFixed(1)}/20 [${examPrediction.rangeLow20.toFixed(1)}–${examPrediction.rangeHigh20.toFixed(1)}] · ${examPrediction.seenConcepts}/${examPrediction.totalConcepts} notions`
        : `Estimated Grade (3PL-IRT): ${examPrediction.expectedGrade20.toFixed(1)}/20 [${examPrediction.rangeLow20.toFixed(1)}–${examPrediction.rangeHigh20.toFixed(1)}] · ${examPrediction.seenConcepts}/${examPrediction.totalConcepts} concepts`
      : isFr
        ? `${pool.length} questions · Généré le ${dateStr}`
        : `${pool.length} questions · Generated ${dateStr}`;

  const printBtnLabel = isFr ? 'Imprimer / Enregistrer en PDF' : 'Print / Save as PDF';
  const sectionFocusTitle = isFr
    ? selection.mode === 'weak'
      ? 'Notions fragiles & erreurs à sécuriser'
      : 'Questions & points essentiels'
    : selection.mode === 'weak'
      ? 'Weak Concepts & Unresolved Mistakes'
      : 'Core Questions & Key Takeaways';
  const sectionNotesTitle = isFr ? 'Fiches Express 60s par chapitre' : '60-Second Chapter Recaps';
  const answerPrefix = isFr ? 'Réponse' : 'Answer';
  const mnemonicPrefix = isFr ? 'Mémo' : 'Memory hook';
  const mistakeBadgeLabel = isFr ? 'Erreur' : 'Mistake';

  const cardsHtml = items
    .map((q) => {
      const qKey = questionKey(q.question, q.options, q.codeSnippet ?? undefined);
      const isMistake = selection.mistakeKeys.has(qKey);
      const answers = q.correctIndices
        .filter((i) => i >= 0 && i < q.options.length)
        .map((i) => escapeHtml(q.options[i]))
        .join(' · ');
      const codeHtml =
        q.codeSnippet && q.codeSnippet.trim().length > 0
          ? `<pre><code>${escapeHtml(q.codeSnippet)}</code></pre>`
          : '';
      const badgeHtml = isMistake
        ? `<span class="badge badge-warn">${mistakeBadgeLabel}</span>`
        : '';
      const mnemonicHtml =
        typeof q.mnemonic === 'string' && q.mnemonic.trim().length > 0
          ? `<p class="mnemonic"><strong>${mnemonicPrefix}:</strong> ${escapeHtml(q.mnemonic.trim())}</p>`
          : '';

      return `<article class="card">
  <div class="card-meta">
    <span class="badge">${escapeHtml(q.topic)}</span>
    ${badgeHtml}
  </div>
  <p class="q-text">${escapeHtml(q.question)}</p>
  ${codeHtml}
  <p class="a-text"><strong>${answerPrefix}:</strong> ${answers}</p>
  <p class="expl">${escapeHtml(q.explanation)}</p>
  ${mnemonicHtml}
</article>`;
    })
    .join('\n');

  const noteTopics = chapterNotes
    ? Object.entries(chapterNotes).filter(([, bullets]) => Array.isArray(bullets) && bullets.length > 0)
    : [];

  const notesHtml =
    noteTopics.length > 0
      ? `<section class="notes-section">
  <h2>${sectionNotesTitle}</h2>
  <div class="notes-grid">
    ${noteTopics
      .map(
        ([topic, bullets]) => `<div class="note-box">
      <h3>${escapeHtml(topic)}</h3>
      <ul>${bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>
    </div>`
      )
      .join('\n    ')}
  </div>
</section>`
      : '';

  return `<!doctype html>
<html lang="${isFr ? 'fr' : 'en'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} — ${escapeHtml(subtitle)}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #0f172a;
      background: #ffffff;
      font-size: 12.5px;
      line-height: 1.45;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 12px;
      border-bottom: 2px solid #0f172a;
      padding-bottom: 10px;
      margin-bottom: 16px;
    }
    h1 { margin: 0; font-size: 18px; letter-spacing: -0.02em; }
    .sub { margin: 2px 0 0; color: #475569; font-size: 12px; }
    .meta { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #334155; }
    .print-btn {
      padding: 7px 14px;
      border: 1px solid #0f172a;
      border-radius: 6px;
      background: #0f172a;
      color: #ffffff;
      font-weight: 600;
      font-size: 12px;
      cursor: pointer;
    }
    h2 {
      font-size: 13.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #0f172a;
      margin: 18px 0 10px;
      border-left: 3px solid #0284c7;
      padding-left: 8px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .card {
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      padding: 9px 11px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .card-meta { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 5px; }
    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      background: #f1f5f9;
      border: 1px solid #cbd5e1;
      font-size: 10px;
      font-weight: 600;
      color: #334155;
    }
    .badge-warn { background: #fef2f2; border-color: #fecaca; color: #b91c1c; }
    .q-text { margin: 0 0 6px; font-weight: 600; color: #0f172a; }
    pre {
      margin: 0 0 6px;
      padding: 6px 8px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10.5px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .a-text { margin: 0 0 4px; color: #065f46; }
    .expl { margin: 0; color: #334155; font-size: 11.5px; }
    .mnemonic { margin: 4px 0 0; color: #0369a1; font-size: 11px; font-style: italic; }
    .notes-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .note-box {
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      padding: 8px 11px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .note-box h3 { margin: 0 0 5px; font-size: 12px; color: #0369a1; }
    .note-box ul { margin: 0; padding-left: 16px; }
    .note-box li { margin-bottom: 3px; font-size: 11.5px; }
    @media (max-width: 720px) {
      .grid, .notes-grid { grid-template-columns: 1fr; }
    }
    @media print {
      body { padding: 0; font-size: 11px; }
      .no-print { display: none !important; }
      header { margin-bottom: 10px; }
    }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${safeTitle}</h1>
      <p class="sub">${escapeHtml(subtitle)}</p>
      <p class="meta">${escapeHtml(examBadge)} · ${dateStr}</p>
    </div>
    <button type="button" class="print-btn no-print" onclick="window.print()">${escapeHtml(printBtnLabel)}</button>
  </header>

  <section>
    <h2>${escapeHtml(sectionFocusTitle)}</h2>
    <div class="grid">
${cardsHtml}
    </div>
  </section>
  ${notesHtml}
</body>
</html>`;
}
