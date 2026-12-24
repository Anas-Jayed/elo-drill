/**
 * Export-warning seams (reviewer 2026-12-24, follow-up to 858782c):
 *  - corrupt-evidence REFRESH: startup-only capture misses corruption
 *    appearing later in the session; handleExportBackup re-captures right
 *    before buildBackup and warns (backupCorruptEvidenceWarn) when the
 *    evidence map is non-empty.
 *  - the pools-modal notice helper: a clean export yields NO notice (the
 *    caller clears the old one first), warnings yield ONE notice carrying
 *    every line.
 * Own FILE on purpose: the evidence map is add-only module state and
 * tests/backup.test.ts deliberately pollutes it — each test file runs in its
 * own process, so the clean-storage assertion below is only sound here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  captureCorruptStorage,
  getCorruptStorageEvidence,
  type RestoreStorage,
} from '../src/engine/backup';
import { DATA_STORAGE_KEYS } from '../src/engine/storage';
import { buildExportWarningNotice } from '../src/utils/exportNotice';

function fakeStorage(initial: Record<string, string>): RestoreStorage {
  const mem = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => (mem.has(key) ? (mem.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      mem.set(key, value);
    },
    removeItem: (key: string) => {
      mem.delete(key);
    },
  };
}

test('clean storage: capture refresh leaves the evidence map empty (no warning)', () => {
  captureCorruptStorage(
    fakeStorage({ [DATA_STORAGE_KEYS.progress]: JSON.stringify({ topicStats: {} }) })
  );
  assert.equal(getCorruptStorageEvidence().size, 0);
});

test('mid-session corruption: pre-export capture feeds the export warning condition', () => {
  // Truthy-but-malformed topicStats: loaders silently reduce it to empty
  // stats, so isCorruptRaw's loader-discard parity captures it.
  captureCorruptStorage(fakeStorage({ [DATA_STORAGE_KEYS.progress]: '{"topicStats":[]}' }));
  // handleExportBackup pushes backupCorruptEvidenceWarn exactly when true:
  assert.ok(getCorruptStorageEvidence().size > 0);
  assert.ok(getCorruptStorageEvidence().has(DATA_STORAGE_KEYS.progress));
});

test('buildExportWarningNotice: clean export → null; warnings → one notice', () => {
  assert.equal(buildExportWarningNotice(undefined, 'Backup warning'), null);
  assert.equal(buildExportWarningNotice({ warnings: [] }, 'Backup warning'), null);
  assert.deepEqual(
    buildExportWarningNotice({ warnings: ['first', 'second'] }, 'Backup warning'),
    { kind: 'warning', title: 'Backup warning', details: ['first', 'second'] }
  );
});