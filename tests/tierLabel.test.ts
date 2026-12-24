/**
 * Idea #3 - E/M/H difficulty labels (Opus 5.6 ruling 2026-12-24).
 * Covers the ruling's test list: tier boundaries, the 1000 default rating
 * (Easy, not Medium - Opus catch), non-finite guards, same-tier vs
 * cross-tier feedback decisions in both directions, and every locale's new
 * keys + the re-signatured deckProgressBadge + dead avgPrefix removal.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { UI_TEXT } from '../src/utils/i18n';
import { tierLabel, tiersChanged } from '../src/utils/tierLabel';

test('tierLabel maps tier boundaries (EN)', () => {
  assert.equal(tierLabel(1074.99, UI_TEXT.en), 'Easy');
  assert.equal(tierLabel(1075, UI_TEXT.en), 'Medium');
  assert.equal(tierLabel(1259.99, UI_TEXT.en), 'Medium');
  assert.equal(tierLabel(1260, UI_TEXT.en), 'Hard');
});

test('tierLabel maps tier boundaries (FR)', () => {
  assert.equal(tierLabel(1074.99, UI_TEXT.fr), 'Facile');
  assert.equal(tierLabel(1075, UI_TEXT.fr), 'Moyen');
  assert.equal(tierLabel(1259.99, UI_TEXT.fr), 'Moyen');
  assert.equal(tierLabel(1260, UI_TEXT.fr), 'Difficile');
});

test('the 1000 default rating is Easy, not Medium (Opus catch)', () => {
  assert.equal(tierLabel(1000, UI_TEXT.en), 'Easy');
  assert.equal(tierLabel(1000, UI_TEXT.fr), 'Facile');
});

test('tierLabel returns an em dash for non-finite input (missing data)', () => {
  assert.equal(tierLabel(Number.NaN, UI_TEXT.en), '—');
  assert.equal(tierLabel(Number.POSITIVE_INFINITY, UI_TEXT.fr), '—');
});

test('tiersChanged is false within the same tier', () => {
  assert.equal(tiersChanged(1100, 1200), false);
  assert.equal(tiersChanged(1000, 1074), false);
  assert.equal(tiersChanged(1260, 1400), false);
});

test('tiersChanged is true across tiers in both directions (incl. downward)', () => {
  assert.equal(tiersChanged(1000, 1100), true); // easy -> medium
  assert.equal(tiersChanged(1300, 1250), true); // hard -> medium (negative delta)
  assert.equal(tiersChanged(1250, 1300), true); // medium -> hard (positive delta)
  assert.equal(tiersChanged(1300, 1000), true); // hard -> easy
});

test('tiersChanged is false when either side is non-finite', () => {
  assert.equal(tiersChanged(Number.NaN, 1200), false);
  assert.equal(tiersChanged(1200, Number.NaN), false);
});

test('EN idea #3 keys', () => {
  const en = UI_TEXT.en;
  assert.equal(en.levelLabel('Medium'), 'Level: Medium');
  assert.equal(en.avgLevelLabel('Hard'), 'Avg level: Hard');
  assert.equal(en.levelNew, 'New');
  assert.equal(en.difficultyModeLabel, 'Question selection');
  assert.equal(en.deckProgressBadge('Medium', 3, 80), 'Level: Medium · 3 ans (80%)');
});

test('FR idea #3 keys', () => {
  const fr = UI_TEXT.fr;
  assert.equal(fr.levelLabel('Moyen'), 'Niveau : Moyen');
  assert.equal(fr.avgLevelLabel('Difficile'), 'Niveau moyen : Difficile');
  assert.equal(fr.levelNew, 'Nouveau');
  assert.equal(fr.difficultyModeLabel, 'Sélection des questions');
  assert.equal(fr.deckProgressBadge('Moyen', 3, 80), 'Niveau : Moyen · 3 rép (80%)');
});

test('dead avgPrefix key removed from both locales', () => {
  assert.equal('avgPrefix' in UI_TEXT.en, false);
  assert.equal('avgPrefix' in UI_TEXT.fr, false);
});