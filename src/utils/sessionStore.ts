import { createDefaultSettings } from '../constants';
import type { DocumentTab, WorkspaceDocument } from '../types';
import { normalizeExportOptions } from './exportOptions';

/** Everything the user or the analysis decided for a frame; pixels are read again from the scan. */
const EDIT_KEYS = [
  'settings', 'colorManagement', 'estimatedFlare', 'estimatedFilmBaseSample', 'estimatedFilmBase',
  'estimatedDensityBalance', 'startupTone', 'toneRange', 'rollMatch', 'conversionUpdate', 'lightSourceId', 'cropSource',
  'rawImportProfile', 'profileId', 'labStyleId', 'rollId', 'exportOptions', 'dirty',
] as const satisfies ReadonlyArray<keyof WorkspaceDocument>;

export type SavedEdit = Pick<WorkspaceDocument, typeof EDIT_KEYS[number]>;

export interface SavedFrame {
  path: string;
  name: string;
  size: number;
  edit: SavedEdit;
}

export interface SavedSession {
  version: 1;
  id: string;
  savedAt: number;
  activePath: string | null;
  frames: SavedFrame[];
}

const DB_NAME = 'darkslide-session';
const STORE = 'sessions';
const KEPT_SESSIONS = 3;

export function captureSession(id: string, tabs: DocumentTab[], activeTabId: string | null): SavedSession {
  const saved = tabs.filter(({ document }) => document.source.nativePath && document.status !== 'loading');
  return {
    version: 1,
    id,
    savedAt: Date.now(),
    activePath: saved.find((tab) => tab.id === activeTabId)?.document.source.nativePath ?? null,
    frames: saved.map(({ document }) => ({
      path: document.source.nativePath!,
      name: document.source.name,
      size: document.source.size,
      edit: Object.fromEntries(EDIT_KEYS.map((key) => [key, document[key]])) as unknown as SavedEdit,
    })),
  };
}

/** Puts a saved edit on a freshly decoded frame, filling settings added since it was saved. */
export function applySavedEdit(document: WorkspaceDocument, edit: SavedEdit): WorkspaceDocument {
  const saved = structuredClone(edit);
  return {
    ...document,
    ...saved,
    settings: createDefaultSettings(saved.settings),
    exportOptions: normalizeExportOptions(saved.exportOptions),
    // The roll may have been deleted, so the import decides which one applies.
    rollId: document.rollId,
  };
}

/** Finds each frame in a folder by name, preferring the same size when several match. */
export function relocateFrames(
  frames: SavedFrame[],
  candidates: Array<{ path: string; name: string; size: number }>,
): SavedFrame[] {
  return frames.map((frame) => {
    const matches = candidates.filter((item) => item.name.toLowerCase() === frame.name.toLowerCase());
    const match = matches.find((item) => item.size === frame.size) ?? matches[0];
    return match ? { ...frame, path: match.path } : frame;
  });
}

function isSavedSession(value: unknown): value is SavedSession {
  const session = value as Partial<SavedSession> | null;
  return session?.version === 1
    && typeof session.id === 'string'
    && typeof session.savedAt === 'number'
    && Array.isArray(session.frames)
    && session.frames.length > 0
    && session.frames.every((frame) => typeof frame?.path === 'string' && typeof frame.name === 'string' && Boolean(frame.edit?.settings));
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export async function loadSessions(): Promise<SavedSession[]> {
  const stored = await withStore<unknown[]>('readonly', (store) => store.getAll());
  return stored.filter(isSavedSession).sort((left, right) => right.savedAt - left.savedAt);
}

export async function deleteSession(id: string): Promise<void> {
  await withStore('readwrite', (store) => store.delete(id));
}

/** A session without frames was closed on purpose, so there is nothing to come back to. */
export async function saveSession(session: SavedSession): Promise<void> {
  if (session.frames.length === 0) return deleteSession(session.id);
  await withStore('readwrite', (store) => store.put(session));
}

/** Sessions from earlier runs, newest first. Only the last few are kept. */
export async function loadPreviousSessions(currentId: string): Promise<SavedSession[]> {
  const previous = (await loadSessions()).filter((session) => session.id !== currentId);
  await Promise.all(previous.slice(KEPT_SESSIONS).map((session) => deleteSession(session.id)));
  return previous.slice(0, KEPT_SESSIONS);
}
