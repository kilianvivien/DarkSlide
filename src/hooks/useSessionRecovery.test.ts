import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS } from '../constants';
import type { DocumentTab, WorkspaceDocument } from '../types';
import { applySavedEdit, captureSession, relocateFrames, type SavedSession } from '../utils/sessionStore';
import { useSessionRecovery } from './useSessionRecovery';

const stored = vi.hoisted(() => new Map<string, unknown>());
const bridge = vi.hoisted(() => ({ isDesktopShell: vi.fn(() => true), openImageFileByPath: vi.fn(), openImageFolder: vi.fn() }));
vi.mock('../utils/fileBridge', () => bridge);
vi.mock('../utils/sessionStore', async (original) => ({
  ...await original<typeof import('../utils/sessionStore')>(),
  loadPreviousSessions: async (id: string) => [...stored.values()].filter((item) => (item as SavedSession).id !== id),
  saveSession: async (session: SavedSession) => { if (session.frames.length) stored.set(session.id, session); else stored.delete(session.id); },
  deleteSession: async (id: string) => { stored.delete(id); },
}));

function makeTab(name: string, change: Partial<WorkspaceDocument> = {}): DocumentTab {
  const document: WorkspaceDocument = {
    id: `id-${name}`,
    source: { id: name, name, mime: 'image/x-raw', extension: '.nef', size: 10, width: 4, height: 3, nativePath: `/roll/${name}` },
    previewLevels: [],
    settings: createDefaultSettings({ exposure: 12 }),
    colorManagement: DEFAULT_COLOR_MANAGEMENT,
    profileId: 'generic-color', labStyleId: null, rollId: 'roll-1',
    exportOptions: DEFAULT_EXPORT_OPTIONS, histogram: null, renderRevision: 5, status: 'ready', dirty: true,
    ...change,
  };
  return { id: document.id, document, rollId: document.rollId, historyStack: [], historyIndex: 0, zoom: 'fit', pan: { x: 0.5, y: 0.5 }, sidebarScrollTop: 0 };
}

const formatError = (error: unknown) => (error instanceof Error ? error.message : String(error));

function setup(tabs: DocumentTab[] = []) {
  const importFile = vi.fn(async (file: File): Promise<string | null> => `id-${file.name}`);
  const setActiveTabId = vi.fn();
  const view = renderHook((props: { tabs: DocumentTab[] }) => useSessionRecovery({
    tabs: props.tabs, activeTabId: props.tabs[0]?.id ?? null, setActiveTabId, importFile, formatError,
  }), { initialProps: { tabs } });
  return { ...view, importFile, setActiveTabId };
}

describe('session recovery', () => {
  beforeEach(() => {
    stored.clear();
    bridge.isDesktopShell.mockReturnValue(true);
    bridge.openImageFolder.mockReset();
    bridge.openImageFileByPath.mockReset().mockImplementation(async (path: string) => {
      const name = path.split('/').pop()!;
      if (path.startsWith('/roll/gone')) throw `File not found: ${path}`;
      return { file: new File([], name), path, size: 10 };
    });
  });

  it('keeps the edits but not the pixels, and skips frames still loading', () => {
    const session = captureSession('s', [makeTab('a.nef'), makeTab('b.nef', { status: 'loading' })], 'id-a.nef');
    expect(session.activePath).toBe('/roll/a.nef');
    expect(session.frames.map((frame) => frame.name)).toEqual(['a.nef']);
    expect(session.frames[0].edit).toMatchObject({ profileId: 'generic-color', dirty: true });
    expect(session.frames[0].edit).not.toHaveProperty('previewLevels');
  });

  it('puts the edit back on the decoded frame and leaves its pixels and roll alone', () => {
    const edit = captureSession('s', [makeTab('a.nef')], null).frames[0].edit;
    const decoded = makeTab('a.nef', { id: 'new', settings: createDefaultSettings(), dirty: false, rollId: 'new-roll', renderRevision: 0 }).document;
    const restored = applySavedEdit(decoded, edit);
    expect(restored).toMatchObject({ id: 'new', dirty: true, rollId: 'new-roll', renderRevision: 0 });
    expect(restored.settings).toEqual(edit.settings);
  });

  it('saves while working and clears the copy once everything is closed', async () => {
    const { rerender } = setup([makeTab('a.nef')]);
    await waitFor(() => expect([...stored.values()]).toMatchObject([{ frames: [{ name: 'a.nef' }] }]));
    rerender({ tabs: [] });
    await waitFor(() => expect(stored.size).toBe(0));
  });

  it('does nothing in the browser, where a path cannot be read again', async () => {
    bridge.isDesktopShell.mockReturnValue(false);
    const { result } = setup([makeTab('a.nef')]);
    await act(() => result.current.flush());
    expect(stored.size).toBe(0);
  });

  it('reopens every frame with its edit, then drops the old copy', async () => {
    const old = captureSession('old', [makeTab('a.nef'), makeTab('b.nef')], 'id-b.nef');
    stored.set('old', old);
    const { result, importFile, setActiveTabId } = setup();
    await waitFor(() => expect(result.current.previousSessions).toHaveLength(1));
    await act(() => result.current.restore(old));
    expect(importFile).toHaveBeenNthCalledWith(2, expect.any(File), '/roll/b.nef', 10, { index: 1, total: 2 }, old.frames[1]);
    expect(setActiveTabId).toHaveBeenLastCalledWith('id-b.nef');
    expect(stored.has('old')).toBe(false);
    expect(result.current.previousSessions).toEqual([]);
    expect(result.current.missing).toBeNull();
  });

  it('opens the rest when a scan is missing and keeps its edit until it is found', async () => {
    const old = captureSession('old', [makeTab('gone.nef'), makeTab('b.nef')], null);
    stored.set('old', old);
    const { result, importFile } = setup();
    await act(() => result.current.restore(old));
    expect(importFile).toHaveBeenCalledTimes(1);
    expect(result.current.missing?.frames).toEqual([{ frame: old.frames[0], reason: 'File not found: /roll/gone.nef' }]);
    expect((stored.get('old') as SavedSession).frames).toEqual([old.frames[0]]);

    bridge.openImageFolder.mockResolvedValue([{ file: new File([], 'GONE.nef'), path: '/moved/GONE.nef', size: 10 }]);
    await act(() => result.current.locateMissing());
    expect(importFile).toHaveBeenLastCalledWith(expect.any(File), '/moved/GONE.nef', 10, { index: 0, total: 1 }, { ...old.frames[0], path: '/moved/GONE.nef' });
    expect(result.current.missing).toBeNull();
    expect(stored.has('old')).toBe(false);
  });

  it('keeps the whole saved copy untouched until a restore has finished', async () => {
    const old = captureSession('old', [makeTab('a.nef'), makeTab('b.nef')], null);
    stored.set('old', old);
    const { result, importFile, rerender } = setup();
    let finish!: (id: string) => void;
    importFile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let done!: Promise<void>;
    await act(async () => { done = result.current.restore(old); });
    rerender({ tabs: [makeTab('a.nef')] });
    await act(() => result.current.flush());
    expect([...stored.values()]).toEqual([old]);
    await act(async () => { finish('id-a.nef'); await done; });
    expect(stored.has('old')).toBe(false);
    expect(stored.size).toBe(1);
  });

  it('matches moved scans by name and prefers the same size', () => {
    const [frame] = captureSession('s', [makeTab('a.nef')], null).frames;
    const found = relocateFrames([frame], [
      { path: '/x/a.nef', name: 'a.nef', size: 99 }, { path: '/y/a.nef', name: 'a.nef', size: 10 },
    ]);
    expect(found[0].path).toBe('/y/a.nef');
    expect(relocateFrames([frame], [])[0]).toBe(frame);
  });
});
