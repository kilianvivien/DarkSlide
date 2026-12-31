import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS } from '../constants';
import { createMemoryIndexedDb, type MemoryIndexedDb } from '../test/memoryIndexedDb';
import type { DocumentTab, DustMark, WorkspaceDocument } from '../types';
import {
  captureScanEdit, chooseEvictions, countScanEdits, deleteScanEdit, forgetScanEdits, loadScanEdit, saveScanEdit, type SavedScanEdit,
} from './editStore';
import { captureSession, deleteSession, loadPreviousSessions, loadSessions, saveSession } from './sessionStore';

let database: MemoryIndexedDb;

function makeDocument(path: string, change: Partial<WorkspaceDocument> = {}): WorkspaceDocument {
  return {
    id: path, source: { id: path, name: path, mime: 'image/x-raw', extension: '.nef', size: 10, width: 4, height: 3, nativePath: path, modifiedMs: 7 },
    previewLevels: [], settings: createDefaultSettings({ exposure: 12 }), colorManagement: DEFAULT_COLOR_MANAGEMENT, profileId: 'generic-color',
    labStyleId: null, rollId: null, exportOptions: DEFAULT_EXPORT_OPTIONS, histogram: null, renderRevision: 5, status: 'ready', dirty: true, ...change,
  };
}
const makeRecord = (path: string, change: Partial<SavedScanEdit> = {}): SavedScanEdit => ({ ...captureScanEdit(makeDocument(path))!, ...change });

beforeEach(() => {
  database = createMemoryIndexedDb();
  vi.stubGlobal('indexedDB', database);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('sessions', () => {
  const session = (id: string, savedAt: number) => ({
    ...captureSession(id, [{ id, document: makeDocument(`/${id}.nef`) } as DocumentTab], id), savedAt,
  });

  it('keeps the three newest earlier ones', async () => {
    for (const at of [1, 2, 3, 4, 5]) await saveSession(session(`s${at}`, at));
    expect((await loadPreviousSessions('s5')).map(({ id }) => id)).toEqual(['s4', 's3', 's2']);
    expect((await loadSessions()).map(({ id }) => id)).toEqual(['s5', 's4', 's3', 's2']);
    await deleteSession('s4');
    expect(await loadSessions()).toHaveLength(3);
  });

  it('stay as they are when edits are stored and forgotten', async () => {
    for (const at of [1, 2, 3]) await saveSession(session(`s${at}`, at));
    const before = await loadSessions();
    await saveScanEdit(makeRecord('/a.nef'));
    await forgetScanEdits();
    expect(await loadSessions()).toEqual(before);
  });

  it('forgets a session whose frames were all closed', async () => {
    await saveSession(session('s1', 1));
    await saveSession({ ...session('s1', 2), frames: [] });
    expect(await loadSessions()).toEqual([]);
  });
});

describe('edits remembered per scan', () => {
  it('stores what was decided for a frame, without its pixels', async () => {
    await saveScanEdit(makeRecord('/a.nef'));
    const stored = await loadScanEdit('/a.nef');
    expect(stored).toMatchObject({ version: 1, key: '/a.nef#main', size: 10, modifiedMs: 7, flatField: null, edit: { settings: { exposure: 12 }, dirty: true } });
    expect(stored!.edit).not.toHaveProperty('previewLevels');
    expect(await loadScanEdit('/b.nef')).toBeNull();
    await deleteScanEdit('/a.nef');
    expect(await loadScanEdit('/a.nef')).toBeNull();
    expect(await countScanEdits()).toBe(0);
  });

  it('reads and writes in the order asked, so the last save counts', async () => {
    void saveScanEdit(makeRecord('/a.nef', { savedAt: 1 }));
    void saveScanEdit(makeRecord('/a.nef', { savedAt: 2 }));
    expect((await loadScanEdit('/a.nef'))?.savedAt).toBe(2);
    expect(await countScanEdits()).toBe(1);
  });

  it('keeps the previous edit when a write fails, and works again afterwards', async () => {
    await saveScanEdit(makeRecord('/a.nef', { savedAt: 1 }));
    database.failWrites = true;
    await expect(saveScanEdit(makeRecord('/a.nef', { savedAt: 2 }))).rejects.toThrow('The disk is full.');
    database.failWrites = false;
    expect((await loadScanEdit('/a.nef'))?.savedAt).toBe(1);
    await saveScanEdit(makeRecord('/a.nef', { savedAt: 3 }));
    expect((await loadScanEdit('/a.nef'))?.savedAt).toBe(3);
  });

  it('drops the oldest first, by number or by size, and never an open one', () => {
    const sizes = [3, 1, 2, 4].map((savedAt) => ({ key: `k${savedAt}`, savedAt, bytes: 10 }));
    expect(chooseEvictions(sizes, new Set(), 4, 40)).toEqual([]);
    expect(chooseEvictions(sizes, new Set(), 2, 40)).toEqual(['k1', 'k2']);
    expect(chooseEvictions(sizes, new Set(), 4, 25)).toEqual(['k1', 'k2']);
    expect(chooseEvictions(sizes, new Set(['k1']), 2, 40)).toEqual(['k2', 'k3']);
  });

  it('has room for 1,000 scans, each with many repairs', () => {
    const marks = Array.from({ length: 200 }, (_, index): DustMark => ({ id: crypto.randomUUID(), kind: 'spot', cx: index / 211.7, cy: index / 317.3, radius: 0.00137 * (1 + index / 7), source: 'auto' }));
    const document = makeDocument('/Users/somebody/Pictures/Scans/2026/Roll 12/frame-0012.nef');
    const plain = JSON.stringify(captureScanEdit(document)).length;
    document.settings.dustRemoval = { ...document.settings.dustRemoval!, marks };
    const repaired = JSON.stringify(captureScanEdit(document)).length;
    expect(plain).toBeLessThan(5_000);
    expect(repaired).toBeLessThan(50_000);
    expect(repaired * 1000).toBeLessThan(50 * 1024 * 1024);
  });
});
