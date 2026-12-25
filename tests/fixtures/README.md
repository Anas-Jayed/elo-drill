# Frozen backup compatibility fixtures

These JSON files are **frozen compatibility baselines** for the backup/restore
path (`src/engine/backup.ts`). They exist so a change that breaks BOTH the
export side and the parse side at once — or that silently stops working with
**old user backups** — is caught by the test suite instead of in the field.

| File | Format | Represents |
|---|---|---|
| `backup-bare-legacy.json` | bare (no `version` field) | a very old progress-only export: no `conceptStats`, no `engineStateVersion`, no `answerHistory`, no `difficultyMode`, no `timingScaleVersion` |
| `backup-v1.json` | `{app, version: 1, exportedAt, progress, mistakes}` | the exact v1 export shape written by `handleExportBackup` before backup schema v2 (`368e15e`) |
| `backup-v2-full.json` | full v2 snapshot (all 7 keys) | the `buildBackup` output shape: pool + progress + savedDecks + deckProgress + activeDeckId + subjectCategories + mistakes |

## Rules (reviewer 2026-12-25, hard)

1. **NEVER regenerate or edit a fixture to make a test pass.** If a fixture
   test fails, the CODE regressed compatibility — fix the code (add a
   migration), not the file.
2. The SHA-256 pins in `tests/backupFixtures.test.ts` make accidental edits
   fail loudly. A pin change is only legitimate when DELIBERATELY freezing a
   new baseline (e.g. a future v3 export), in the same commit that documents
   why, with the date and reason in the test file.
3. Data is anonymized/synthetic (no real student data exists in this repo) but
   format-faithful: field shapes mirror what the corresponding era's export
   handler actually wrote (v1 shape verified from `git show 368e15e^:src/App.tsx`).
4. Frozen 2026-12-25 at HEAD `e145bb1` against backup schema v2
   (`BACKUP_SCHEMA_VERSION = 2`, `TIMING_SCALE_VERSION = 2`).

Adding a fixture for a NEW export format (v3) is fine; touching an existing
one is not.
