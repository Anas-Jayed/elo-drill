import { getDifficultyTier } from '../engine/behaviorTelemetry';
import { UI_TEXT, type Lang } from './i18n';

export type Translations = (typeof UI_TEXT)[Lang];

/**
 * Idea #3 (E/M/H labels) — shared UI helper mapping an Elo value to its
 * localized difficulty-tier label. Non-finite input returns an em dash:
 * "missing data", deliberately distinct from the "New" (levelNew) state
 * used for unattempted topics/chapters/decks.
 */
export function tierLabel(elo: number, t: Translations): string {
  if (!Number.isFinite(elo)) return '—';
  const tier = getDifficultyTier(elo);
  return tier === 'easy'
    ? t.diffEasy
    : tier === 'hard'
      ? t.diffHard
      : t.diffMedium;
}

/**
 * True when two Elo values fall in different difficulty tiers. Drives the
 * QuestionCard feedback line: "Topic: Medium (+12 Elo)" when the tier is
 * unchanged, "Topic: Medium → Hard (+12 Elo)" when it changes. Non-finite
 * input is never considered a change.
 */
export function tiersChanged(prevElo: number, newElo: number): boolean {
  if (!Number.isFinite(prevElo) || !Number.isFinite(newElo)) return false;
  return getDifficultyTier(prevElo) !== getDifficultyTier(newElo);
}