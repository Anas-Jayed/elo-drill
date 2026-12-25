/**
 * Idea #16: Shareable `/20` Ability Card (SVG/PNG + compact text summary).
 *
 * Psychometric invariant (Opus 5.6 ruling):
 *   The displayed `/20` score MUST come from the canonical 3PL-IRT EAP × FSRS-6
 *   estimated ability (`ExamReadinessPrediction`), NEVER from raw session `%`.
 *   When `evidenceQuality === 'insufficient'`, the card honestly displays an
 *   insufficient-evidence state rather than fabricating a grade.
 *
 * Pure module for string/SVG generation (strict XML escaping, zero external
 * assets so `<canvas>` PNG rasterization never taints).
 */

import type { ExamReadinessPrediction } from '../engine/psychometrics';
import type { ChapterOverview } from '../types/quiz';
import type { Lang } from './i18n';

export interface AbilityShareCardParams {
  poolTitle: string;
  examNow: ExamReadinessPrediction;
  examIn7d?: ExamReadinessPrediction;
  chapters: ChapterOverview[];
  totalAnswered: number;
  lang: Lang;
  shareUrl?: string | null;
  generatedAt?: Date;
}

const XML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

/** Strictly escape dynamic strings for XML/SVG text nodes and attributes. */
export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => XML_ESCAPE_MAP[ch] ?? ch);
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function pickHighlightChapters(chapters: ChapterOverview[]): {
  strongest: ChapterOverview | null;
  focus: ChapterOverview | null;
} {
  const seen = chapters.filter((c) => c.seenConcepts > 0);
  if (seen.length === 0) return { strongest: null, focus: null };
  const sorted = [...seen].sort((a, b) => b.masteryPct - a.masteryPct || b.elo - a.elo);
  const strongest = sorted[0] ?? null;
  const weakest = sorted[sorted.length - 1] ?? null;
  const focus = weakest && strongest && weakest.topic !== strongest.topic ? weakest : null;
  return { strongest, focus };
}

function scoreAccentColor(examNow: ExamReadinessPrediction): string {
  if (examNow.evidenceQuality === 'insufficient') return '#94A3B8';
  if (examNow.expectedGrade20 >= 14) return '#34D399';
  if (examNow.expectedGrade20 >= 10) return '#38BDF8';
  return '#FBBF24';
}

/**
 * Build a clean, copy-pasteable Discord / WhatsApp / study-group summary
 * grounded strictly in the 3PL-IRT EAP ability estimate (not raw accuracy %).
 */
export function buildAbilityShareText(params: AbilityShareCardParams): string {
  const { poolTitle, examNow, chapters, totalAnswered, lang, shareUrl } = params;
  const isFr = lang === 'fr';
  const title = truncateText(poolTitle || 'ELO Drill', 64);
  const { strongest, focus } = pickHighlightChapters(chapters);

  const lines: string[] = [];
  if (examNow.evidenceQuality === 'insufficient') {
    lines.push(
      isFr
        ? `ELO Drill — ${title}`
        : `ELO Drill — ${title}`
    );
    lines.push(
      isFr
        ? `Estimation /20 (3PL-IRT) : données en cours (${examNow.seenConcepts}/${examNow.totalConcepts} notions couvertes · ${totalAnswered} rép.)`
        : `Estimated /20 (3PL-IRT): gathering evidence (${examNow.seenConcepts}/${examNow.totalConcepts} concepts covered · ${totalAnswered} ans)`
    );
  } else {
    const grade = examNow.expectedGrade20.toFixed(1);
    const low = examNow.rangeLow20.toFixed(1);
    const high = examNow.rangeHigh20.toFixed(1);
    const passPct = Math.round(examNow.passProb * 100);
    lines.push(
      isFr
        ? `ELO Drill — ${title} · Estimation : ${grade}/20 [${low}–${high}]`
        : `ELO Drill — ${title} · Estimated: ${grade}/20 [${low}–${high}]`
    );
    lines.push(
      isFr
        ? `Modèle 3PL-IRT EAP · Réussite (≥10/20) : ${passPct}% · ${examNow.seenConcepts}/${examNow.totalConcepts} notions`
        : `3PL-IRT EAP Model · Pass chance (≥10/20): ${passPct}% · ${examNow.seenConcepts}/${examNow.totalConcepts} concepts`
    );
  }

  if (strongest) {
    const parts: string[] = [
      isFr
        ? `Point fort : ${strongest.topic} (${strongest.masteryPct}%)`
        : `Strongest: ${strongest.topic} (${strongest.masteryPct}%)`,
    ];
    if (focus) {
      parts.push(
        isFr
          ? `À renforcer : ${focus.topic} (${focus.masteryPct}%)`
          : `Focus next: ${focus.topic} (${focus.masteryPct}%)`
      );
    }
    lines.push(parts.join(' · '));
  }

  if (shareUrl && shareUrl.trim().length > 0) {
    lines.push(shareUrl.trim());
  }

  return lines.join('\n');
}

/**
 * Build a self-contained 1200x630 dark-theme SVG ability card matching
 * ELO Drill's visual identity. Uses system fonts only so canvas PNG export
 * works offline with zero tainting.
 */
export function buildAbilityCardSvg(params: AbilityShareCardParams): string {
  const {
    poolTitle,
    examNow,
    examIn7d,
    chapters,
    totalAnswered,
    lang,
    shareUrl,
    generatedAt = new Date(),
  } = params;

  const isFr = lang === 'fr';
  const accent = scoreAccentColor(examNow);
  const insufficient = examNow.evidenceQuality === 'insufficient';
  const dateStr = generatedAt.toISOString().slice(0, 10);

  const safeTitle = escapeXml(truncateText(poolTitle || 'ELO Drill', 48));
  const headingLabel = escapeXml(
    isFr ? 'NOTE ESTIMÉE (MODÈLE 3PL-IRT EAP)' : 'ESTIMATED ABILITY (3PL-IRT EAP)'
  );
  const gradeDisplay = insufficient ? '—' : examNow.expectedGrade20.toFixed(1);
  const rangeDisplay = insufficient
    ? escapeXml(
        isFr
          ? 'Données insuffisantes — continue sur plusieurs thèmes'
          : 'Insufficient evidence — answer across more topics'
      )
    : escapeXml(
        isFr
          ? `Intervalle estimé : [${examNow.rangeLow20.toFixed(1)} – ${examNow.rangeHigh20.toFixed(1)}] / 20`
          : `Model range: [${examNow.rangeLow20.toFixed(1)} – ${examNow.rangeHigh20.toFixed(1)}] / 20`
      );

  const passBadge = insufficient
    ? escapeXml(isFr ? `${totalAnswered} réponses` : `${totalAnswered} answers`)
    : escapeXml(
        isFr
          ? `Réussite ≥ 10/20 : ${Math.round(examNow.passProb * 100)} %`
          : `Pass chance ≥ 10/20: ${Math.round(examNow.passProb * 100)}%`
      );

  const retentionLine =
    !insufficient && examIn7d && !examIn7d.insufficientRetentionData
      ? escapeXml(
          isFr
            ? `Projection +7j (sans révision, FSRS-6) : ${examIn7d.expectedGrade20.toFixed(1)}/20`
            : `+7d retention forecast (no study, FSRS-6): ${examIn7d.expectedGrade20.toFixed(1)}/20`
        )
      : escapeXml(
          isFr
            ? `Notions couvertes : ${examNow.seenConcepts}/${examNow.totalConcepts} · ${totalAnswered} réponses`
            : `Concepts covered: ${examNow.seenConcepts}/${examNow.totalConcepts} · ${totalAnswered} answers`
        );

  const { strongest, focus } = pickHighlightChapters(chapters);
  const footerSummary = strongest
    ? escapeXml(
        truncateText(
          focus
            ? isFr
              ? `Fort : ${strongest.topic} (${strongest.masteryPct}%) · Focus : ${focus.topic} (${focus.masteryPct}%)`
              : `Strongest: ${strongest.topic} (${strongest.masteryPct}%) · Focus: ${focus.topic} (${focus.masteryPct}%)`
            : isFr
              ? `Point fort : ${strongest.topic} (${strongest.masteryPct}%)`
              : `Strongest: ${strongest.topic} (${strongest.masteryPct}%)`,
          74
        )
      )
    : escapeXml(
        isFr
          ? 'Révision adaptative open-source · 3PL-IRT EAP × FSRS-6'
          : 'Open-source adaptive MCQ practice · 3PL-IRT EAP × FSRS-6'
      );

  const footerHost = escapeXml(
    truncateText(
      shareUrl ? shareUrl.replace(/^https?:\/\//i, '') : 'jayed.is-a.dev/elo-drill',
      42
    )
  );

  // Top 5 chapters for the right-hand mastery breakdown
  const visibleChapters = chapters.slice(0, 5);
  const chapterRowsSvg = visibleChapters
    .map((ch, idx) => {
      const y = 212 + idx * 62;
      const barWidth = 420;
      const fillWidth =
        ch.seenConcepts > 0 ? Math.max(10, Math.round((ch.masteryPct / 100) * barWidth)) : 0;
      const barColor =
        ch.tier === 'mastered'
          ? '#10B981'
          : ch.tier === 'ready'
            ? '#38BDF8'
            : '#F59E0B';
      const pctText = ch.seenConcepts > 0 ? `${ch.masteryPct}%` : '—';
      const topicLabel = escapeXml(truncateText(ch.topic, 30));

      return `  <g transform="translate(680, ${y})">
    <text x="0" y="0" fill="#E2E8F0" font-size="18" font-weight="600">${topicLabel}</text>
    <text x="${barWidth}" y="0" fill="#94A3B8" font-size="16" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" text-anchor="end">${pctText}</text>
    <rect x="0" y="14" width="${barWidth}" height="12" rx="6" fill="#1E293B" />
    ${fillWidth > 0 ? `<rect x="0" y="14" width="${fillWidth}" height="12" rx="6" fill="${barColor}" />` : ''}
  </g>`;
    })
    .join('\n');

  const chaptersTitle = escapeXml(isFr ? 'MAÎTRISE PAR CHAPITRE' : 'CHAPTER MASTERY');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${safeTitle}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090D16" />
      <stop offset="55%" stop-color="#0F172A" />
      <stop offset="100%" stop-color="#0B1324" />
    </linearGradient>
    <radialGradient id="glow" cx="25%" cy="35%" r="55%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.16" />
      <stop offset="100%" stop-color="${accent}" stop-opacity="0" />
    </radialGradient>
  </defs>

  <rect width="1200" height="630" fill="url(#bgGrad)" />
  <rect width="1200" height="630" fill="url(#glow)" />
  <rect x="28" y="28" width="1144" height="574" rx="24" fill="#0D1422" fill-opacity="0.72" stroke="#1E293B" stroke-width="2" />

  <g font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif">
    <!-- Top Bar -->
    <rect x="64" y="64" width="144" height="36" rx="10" fill="#0E1E30" stroke="#38BDF8" stroke-opacity="0.45" />
    <text x="136" y="88" fill="#7DD3FC" font-size="16" font-weight="700" letter-spacing="1.5" text-anchor="middle">ELO DRILL</text>
    <text x="228" y="88" fill="#94A3B8" font-size="18" font-weight="600">${safeTitle}</text>
    <text x="1136" y="88" fill="#64748B" font-size="15" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" text-anchor="end">${dateStr}</text>

    <line x1="64" y1="122" x2="1136" y2="122" stroke="#1E293B" stroke-width="1.5" />

    <!-- Left Column: Estimated /20 Ability -->
    <text x="64" y="172" fill="#7DD3FC" font-size="14" font-weight="700" letter-spacing="1.4">${headingLabel}</text>

    <text x="64" y="302" fill="${accent}" font-size="124" font-weight="800" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${gradeDisplay}</text>
    <text x="${insufficient ? 170 : gradeDisplay.length <= 3 ? 315 : 390}" y="302" fill="#64748B" font-size="44" font-weight="600" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">/ 20</text>

    <text x="64" y="352" fill="#CBD5E1" font-size="20" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${rangeDisplay}</text>

    <rect x="64" y="382" width="330" height="42" rx="10" fill="#111C2E" stroke="${accent}" stroke-opacity="0.45" />
    <text x="84" y="409" fill="${accent}" font-size="18" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${passBadge}</text>

    <text x="64" y="468" fill="#94A3B8" font-size="17">${retentionLine}</text>

    <!-- Vertical Divider -->
    <line x1="636" y1="156" x2="636" y2="508" stroke="#1E293B" stroke-width="1.5" />

    <!-- Right Column: Chapter Mastery -->
    <text x="680" y="172" fill="#94A3B8" font-size="14" font-weight="700" letter-spacing="1.4">${chaptersTitle}</text>
${chapterRowsSvg}

    <!-- Footer -->
    <line x1="64" y1="534" x2="1136" y2="534" stroke="#1E293B" stroke-width="1.5" />
    <text x="64" y="572" fill="#94A3B8" font-size="16">${footerSummary}</text>
    <text x="1136" y="572" fill="#38BDF8" font-size="16" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" text-anchor="end">${footerHost}</text>
  </g>
</svg>`;
}

/**
 * Browser helper: rasterizes the SVG card into a crisp PNG and triggers a download,
 * falling back to downloading the `.svg` directly if canvas/Image rendering fails.
 */
export async function downloadAbilityCardImage(
  svgMarkup: string,
  filenameBase: string
): Promise<'png' | 'svg'> {
  const triggerDownload = (blob: Blob, ext: 'png' | 'svg') => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filenameBase}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  try {
    const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const svgUrl = URL.createObjectURL(svgBlob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('SVG image load failed'));
        image.src = svgUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = 1200;
      canvas.height = 630;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D context unavailable');
      ctx.drawImage(img, 0, 0, 1200, 630);
      const pngBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/png')
      );
      if (!pngBlob) throw new Error('PNG encoding failed');
      triggerDownload(pngBlob, 'png');
      return 'png';
    } finally {
      URL.revokeObjectURL(svgUrl);
    }
  } catch {
    triggerDownload(new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' }), 'svg');
    return 'svg';
  }
}
