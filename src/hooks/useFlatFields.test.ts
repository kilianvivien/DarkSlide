import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES } from '../constants';
import type { CaptureSetup, DocumentTab, WorkspaceDocument } from '../types';
import type { FlatFieldProfile } from '../utils/flatField';
import { resetFlatFieldNoticesForTests } from '../utils/flatFieldNotices';
import { addFlatFieldReference, decideFlatField, getFlatFieldState, resetFlatFieldStoreForTests, toFlatFieldChoice } from '../utils/flatFieldStore';
import { _clearToastsForTesting, getToasts } from '../utils/toastStore';
import { getScanCapture, useFlatFields } from './useFlatFields';

const color = FILM_PROFILES.find((profile) => profile.id === 'generic-color')!;
const f11: CaptureSetup = { camera: 'Nikon Z f', lens: '60mm f/2.8', focalMm: 60, aperture: 11 };
const f2: CaptureSetup = { ...f11, aperture: 2 };
const profile = (name: string) => ({
  version: 1, name, width: 4, height: 3, gridWidth: 2, gridHeight: 2, gains: new Array(12).fill(1.1), maxCorrectionStops: 0.1, createdAt: 1,
}) satisfies FlatFieldProfile;
const base = (r: number) => ({ sample: { r, g: 100, b: 85 }, source: 'outer-border' as const, confidence: 0.9, rejectedCandidates: 0, clamped: false });

function makeTab(id: string, capture: CaptureSetup, change: Partial<WorkspaceDocument> = {}): DocumentTab {
  const settings = { ...createDefaultSettings(), exposure: 15, fittedTone: { exposure: 5, blackPoint: 0 } };
  const document: WorkspaceDocument = {
    id, source: { id, name: `${id}.nef`, mime: 'image/x-raw-rgba', extension: '.nef', size: 1, width: 4, height: 3, capture },
    previewLevels: [], settings, colorManagement: DEFAULT_COLOR_MANAGEMENT, estimatedFilmBase: base(95), startupTone: { exposure: 5, blackPoint: 0 },
    profileId: color.id, labStyleId: null, rollId: null, exportOptions: DEFAULT_EXPORT_OPTIONS,
    histogram: null, renderRevision: 0, status: 'ready', dirty: false, flatField: null, ...change,
  };
  return { id, document, rollId: null, historyStack: [{ settings, labStyleId: null }], historyIndex: 0, zoom: 'fit', pan: { x: 0, y: 0 }, sidebarScrollTop: 0 };
}

function setup(tabs: DocumentTab[]) {
  const tabsRef = { current: tabs };
  const worker = { changeFlatField: vi.fn(async (_id: string, _profile: FlatFieldProfile | null) => ({ previewLevels: [], estimatedFilmBase: base(120), startupTone: { exposure: 9, blackPoint: 0 } })) };
  const rematchFrames = vi.fn(async () => undefined);
  const { result } = renderHook(() => useFlatFields({
    tabsRef, workerClientRef: { current: worker as never }, profilesById: new Map([[color.id, color]]), fallbackProfile: color,
    updateTabById: (id, updater) => { tabsRef.current = tabsRef.current.map((tab) => (tab.id === id ? updater(tab) : tab)); },
    rematchFrames, pictureFrame: vi.fn(async () => undefined), invalidatePreview: vi.fn(), formatError: String,
  }));
  const get = (id: string) => tabsRef.current.find((tab) => tab.id === id)!;
  const announce = (id: string) => result.current.announceFlatField(get(id).document, decideFlatField(getScanCapture(get(id).document)!).match);
  return { result, get, worker, rematchFrames, announce };
}
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });

describe('useFlatFields', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetFlatFieldStoreForTests();
    resetFlatFieldNoticesForTests();
    _clearToastsForTesting();
  });

  it('shows both values of a mismatch once, and corrects only the undecided frames of that setup', async () => {
    addFlatFieldReference(profile('flat-f11'), f11);
    const view = setup([makeTab('a', f2), makeTab('b', f2), makeTab('edited', f2, { dirty: true }), makeTab('other', { ...f11, aperture: 4 })]);
    act(() => { view.announce('a'); view.announce('b'); });
    expect(getToasts()).toHaveLength(1);
    expect(getToasts()[0].message).toContain('a.nef was taken with f/2, the reference flat-f11 with f/11.');

    act(() => getToasts()[0].action!.run());
    await settle();
    const choice = toFlatFieldChoice(getFlatFieldState().references[0]);
    expect(view.worker.changeFlatField.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(view.get('a').document).toMatchObject({ flatField: choice, dirty: false, estimatedFilmBase: { sample: { r: 120 } }, settings: { exposure: 19 } });
    expect(view.get('a').historyStack[0].settings.exposure).toBe(19);
    expect(view.get('edited').document.flatField).toBeNull();
    // Later scans of that setup follow the answer.
    expect(decideFlatField({ width: 4, height: 3, setup: f2 })).toMatchObject({ reference: { id: choice!.id }, match: null });
  });

  it('offers both of two equal references', async () => {
    addFlatFieldReference(profile('first'), f11);
    addFlatFieldReference(profile('second'), f11);
    const view = setup([makeTab('a', f11)]);
    act(() => view.announce('a'));
    const [toast] = getToasts();
    expect([toast.action?.label, toast.secondAction?.label]).toEqual(['Use second', 'Use first']);
    act(() => toast.secondAction!.run());
    await settle();
    expect(view.worker.changeFlatField).toHaveBeenCalledWith('a', expect.objectContaining({ name: 'first' }));
  });

  it('makes a choice in the panel part of the edit, matches the roll again and offers the other frames', async () => {
    addFlatFieldReference(profile('flat'), f11);
    const choice = toFlatFieldChoice(getFlatFieldState().references[0]);
    const rollMatch = { analysis: { filmBase: base(95), densityBalance: null, flare: [0, 0, 0] as [number, number, number] }, startupTone: null, toneRange: null };
    const view = setup([makeTab('a', f11, { flatField: choice, rollMatch }), makeTab('b', f11, { flatField: choice })]);
    await act(() => view.result.current.chooseFlatField('a', null));
    expect(view.worker.changeFlatField).toHaveBeenCalledWith('a', null);
    expect(view.get('a').document).toMatchObject({ flatField: null, dirty: true, rollMatch: null });
    expect(view.rematchFrames).toHaveBeenCalledWith(['a']);
    expect(view.get('b').document.flatField).toEqual(choice);
    act(() => getToasts()[0].action!.run());
    await settle();
    expect(view.get('b').document.flatField).toBeNull();
  });

  it('keeps a frame as it was when its file cannot be read', async () => {
    addFlatFieldReference(profile('flat'), f11);
    const view = setup([makeTab('a', f11)]);
    view.worker.changeFlatField.mockRejectedValueOnce(new Error('gone'));
    const before = view.get('a');
    await act(() => view.result.current.chooseFlatField('a', toFlatFieldChoice(getFlatFieldState().references[0])));
    expect(view.get('a')).toBe(before);
    expect(getToasts()[0]).toMatchObject({ level: 'error' });
  });
});
