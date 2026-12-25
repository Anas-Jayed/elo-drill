/**
 * Key-free IndexedDB persistence for completed BYO generation slots (Opus Round 4).
 *
 * Security invariant:
 *   NEVER stores API keys, PKCE verifiers, or auth tokens. Only persists
 *   sanitized completed question drafts so a browser refresh (which wipes the
 *   RAM-only OpenRouter key) does not lose already-generated MCQs.
 */

import type { PoolQuestion } from '../types/quiz';

const DB_NAME = 'elo_drill_byo_drafts_v1';
const DB_VERSION = 1;
const STORE_NAME = 'drafts';
const MAX_STORED_DRAFTS = 12;

export interface ByoDraftRecord {
  readonly id: string;
  readonly updatedAtMs: number;
  readonly title: string;
  readonly modelId: string;
  readonly questions: PoolQuestion[];
  readonly chapterNotes?: Record<string, string[]>;
  readonly warnings: string[];
  readonly estimatedSpendUsd: number;
}

/** Whitelist-copy record so no secret/key field can ever slip into IndexedDB. */
export function sanitizeDraftForStorage(draft: ByoDraftRecord): ByoDraftRecord {
  return {
    id: String(draft.id).slice(0, 80),
    updatedAtMs: Number.isFinite(draft.updatedAtMs) ? draft.updatedAtMs : Date.now(),
    title: String(draft.title || 'Generated Draft').slice(0, 120),
    modelId: String(draft.modelId || 'unknown').slice(0, 120),
    questions: Array.isArray(draft.questions) ? draft.questions : [],
    ...(draft.chapterNotes && Object.keys(draft.chapterNotes).length > 0
      ? { chapterNotes: draft.chapterNotes }
      : {}),
    warnings: Array.isArray(draft.warnings)
      ? draft.warnings.slice(0, 20).map((w) => String(w).slice(0, 240))
      : [],
    estimatedSpendUsd:
      typeof draft.estimatedSpendUsd === 'number' && Number.isFinite(draft.estimatedSpendUsd)
        ? Math.max(0, draft.estimatedSpendUsd)
        : 0,
  };
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDraftDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open BYO draft database'));
  });
}

export async function saveByoDraft(draft: ByoDraftRecord): Promise<boolean> {
  if (!hasIndexedDb()) return false;
  const clean = sanitizeDraftForStorage(draft);
  let db: IDBDatabase | null = null;
  try {
    db = await openDraftDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(clean);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to write BYO draft'));
    });

    // Enforce small cap by pruning oldest entries
    const all = await loadByoDrafts();
    if (all.length > MAX_STORED_DRAFTS) {
      const toDelete = all.slice(MAX_STORED_DRAFTS);
      await Promise.all(toDelete.map((d) => deleteByoDraft(d.id)));
    }
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export async function loadByoDrafts(): Promise<ByoDraftRecord[]> {
  if (!hasIndexedDb()) return [];
  let db: IDBDatabase | null = null;
  try {
    db = await openDraftDb();
    const rows = await new Promise<ByoDraftRecord[]>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as ByoDraftRecord[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error('Failed to read BYO drafts'));
    });
    return rows
      .filter((r) => r && typeof r.id === 'string' && Array.isArray(r.questions))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export async function deleteByoDraft(id: string): Promise<boolean> {
  if (!hasIndexedDb()) return false;
  let db: IDBDatabase | null = null;
  try {
    db = await openDraftDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete BYO draft'));
    });
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
