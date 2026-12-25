/**
 * Idea #12: Weak/strong summary consolidation (shared pure selector for
 * CourseMapPanel & AnalyticsPanel — zero new engine math).
 *
 * Uses the existing `ChapterOverview` records from `computeChapterOverviews`
 * plus unresolved counts from `MistakeStore` so both panels agree 100% on
 * which topics are Strong Points vs. Weak Points, and never misclassify
 * unattempted ("New") chapters as weak or strong.
 */

import { computePoolQuestionKeys, type MistakeStore } from '../engine/mistakeNotebook';
import type { ChapterOverview, PoolQuestion } from '../types/quiz';

export interface TopicStrengthItem {
  chapter: ChapterOverview;
  unresolvedMistakes: number;
}

export interface WeakStrongSummary {
  weakest: TopicStrengthItem[];
  strongest: TopicStrengthItem[];
  unstartedCount: number;
  attemptedCount: number;
}

export function summarizeStrengths(
  chapters: ChapterOverview[],
  pool: PoolQuestion[],
  mistakeStore?: MistakeStore,
  limit = 4
): WeakStrongSummary {
  const poolKeys = computePoolQuestionKeys(pool);
  const mistakesByTopic = new Map<string, number>();

  if (mistakeStore) {
    for (const entry of mistakeStore.entries) {
      if (entry.resolvedAtMs !== undefined) continue;
      if (!poolKeys.has(entry.questionKey)) continue;
      mistakesByTopic.set(entry.topic, (mistakesByTopic.get(entry.topic) ?? 0) + 1);
    }
  }

  const attempted: TopicStrengthItem[] = [];
  let unstartedCount = 0;

  for (const ch of chapters) {
    if (ch.seenConcepts > 0) {
      attempted.push({
        chapter: ch,
        unresolvedMistakes: mistakesByTopic.get(ch.topic) ?? 0,
      });
    } else {
      unstartedCount += 1;
    }
  }

  if (attempted.length === 0) {
    return { weakest: [], strongest: [], unstartedCount, attemptedCount: 0 };
  }

  if (attempted.length === 1) {
    const only = attempted[0];
    const isWeak =
      only.chapter.needsStabilization ||
      only.unresolvedMistakes > 0 ||
      only.chapter.masteryPct < 65;
    return {
      weakest: isWeak ? [only] : [],
      strongest: isWeak ? [] : [only],
      unstartedCount,
      attemptedCount: 1,
    };
  }

  const byWeakness = [...attempted].sort((a, b) => {
    // Urgent stabilization or unresolved mistakes pull a topic up the focus list
    const scoreA =
      a.chapter.masteryPct -
      a.unresolvedMistakes * 8 -
      (a.chapter.needsStabilization ? 12 : 0);
    const scoreB =
      b.chapter.masteryPct -
      b.unresolvedMistakes * 8 -
      (b.chapter.needsStabilization ? 12 : 0);
    return scoreA - scoreB || a.chapter.elo - b.chapter.elo;
  });

  const byStrength = [...attempted].sort(
    (a, b) =>
      b.chapter.masteryPct - a.chapter.masteryPct ||
      a.unresolvedMistakes - b.unresolvedMistakes ||
      b.chapter.elo - a.chapter.elo
  );

  const half = Math.max(1, Math.min(limit, Math.ceil(attempted.length / 2)));
  const weakest = byWeakness.slice(0, half);
  const weakSet = new Set(weakest.map((w) => w.chapter.topic));

  // Keep strongest disjoint from weakest so the same topic never appears in both lists
  const strongest = byStrength
    .filter((item) => !weakSet.has(item.chapter.topic))
    .slice(0, limit);

  return {
    weakest,
    strongest,
    unstartedCount,
    attemptedCount: attempted.length,
  };
}
