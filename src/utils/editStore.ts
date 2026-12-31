import type { WorkspaceDocument } from '../types';
import { type LocalDatabase, withDatabase } from './localDatabase';
import { captureEdit, type SavedEdit } from './sessionStore';

// The last edit of every scan, found again by its path when the scan is opened
// later. Kept apart from `darkslide-session`, which 1.4 could no longer open
// with a higher version number.

export interface SavedScanEdit {
  version: 1;
  /** `${path}#${frame}` */
  key: string;
  path: string;
  /** 1.6 adds more frames per scan. */
  frame: 'main';
  size: number;
  /** Null when the system could not tell. */
  modifiedMs: number | null;
  savedAt: number;
  edit: SavedEdit;
  /** For the flat field chosen per setup. */
  flatField: { id: string; revision: number } | null;
}

/** What is known of each record without reading it. */
export interface EditSize { key: string; savedAt: number; bytes: number }

const DATABASE: LocalDatabase = { name: 'darkslide-edits', stores: { edits: 'key', sizes: 'key' } };
export const MAX_EDITS = 1000;
export const MAX_EDIT_BYTES = 50 * 1024 * 1024;

export const getEditKey = (path: string, frame = 'main') => `${path}#${frame}`;

export function captureScanEdit(document: WorkspaceDocument): SavedScanEdit | null {
  const { nativePath, size, modifiedMs } = document.source;
  if (!nativePath) return null;
  return {
    version: 1, key: getEditKey(nativePath), path: nativePath, frame: 'main', size, modifiedMs: modifiedMs ?? null,
    savedAt: Date.now(), edit: captureEdit(document), flatField: null,
  };
}

/** The oldest edits beyond either limit. An open frame keeps its edit. */
export function chooseEvictions(sizes: EditSize[], openKeys: ReadonlySet<string>, maxEdits = MAX_EDITS, maxBytes = MAX_EDIT_BYTES): string[] {
  let count = sizes.length;
  let bytes = sizes.reduce((sum, item) => sum + item.bytes, 0);
  const evicted: string[] = [];
  for (const item of [...sizes].sort((left, right) => left.savedAt - right.savedAt)) {
    if (count <= maxEdits && bytes <= maxBytes) break;
    if (openKeys.has(item.key)) continue;
    evicted.push(item.key);
    count -= 1;
    bytes -= item.bytes;
  }
  return evicted;
}

// One at a time and in the order asked, so an older save never lands last and
// a scan that is opened again sees the edit it was just closed with.
let last: Promise<unknown> = Promise.resolve();
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work, work);
  last = next.catch(() => undefined);
  return next;
}

export function saveScanEdit(record: SavedScanEdit, openKeys: ReadonlySet<string> = new Set()): Promise<void> {
  const size: EditSize = { key: record.key, savedAt: record.savedAt, bytes: JSON.stringify(record).length };
  return inOrder(async () => {
    await withDatabase(DATABASE, 'readwrite', (transaction) => {
      const edits = transaction.objectStore('edits');
      const sizes = transaction.objectStore('sizes');
      edits.put(record);
      sizes.put(size);
      const all = sizes.getAll() as IDBRequest<EditSize[]>;
      all.onsuccess = () => {
        chooseEvictions(all.result, new Set([...openKeys, record.key])).forEach((key) => {
          edits.delete(key);
          sizes.delete(key);
        });
      };
      return all;
    });
  });
}

function isSavedScanEdit(value: unknown): value is SavedScanEdit {
  const record = value as Partial<SavedScanEdit> | null | undefined;
  return record?.version === 1
    && typeof record.path === 'string'
    && typeof record.size === 'number'
    && (record.modifiedMs === null || typeof record.modifiedMs === 'number')
    && typeof record.savedAt === 'number'
    && Boolean(record.edit?.settings);
}

export async function loadScanEdit(path: string): Promise<SavedScanEdit | null> {
  const stored = await inOrder(() => withDatabase<unknown>(DATABASE, 'readonly', (transaction) => transaction.objectStore('edits').get(getEditKey(path))));
  return isSavedScanEdit(stored) ? stored : null;
}

export function deleteScanEdit(path: string): Promise<void> {
  return inOrder(async () => {
    await withDatabase(DATABASE, 'readwrite', (transaction) => {
      transaction.objectStore('sizes').delete(getEditKey(path));
      return transaction.objectStore('edits').delete(getEditKey(path));
    });
  });
}

export function forgetScanEdits(): Promise<void> {
  return inOrder(async () => {
    await withDatabase(DATABASE, 'readwrite', (transaction) => {
      transaction.objectStore('sizes').clear();
      return transaction.objectStore('edits').clear();
    });
  });
}

export function countScanEdits(): Promise<number> {
  return inOrder(() => withDatabase(DATABASE, 'readonly', (transaction) => transaction.objectStore('sizes').count()));
}
