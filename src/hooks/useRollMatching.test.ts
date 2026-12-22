import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, DEFAULT_COLOR_MANAGEMENT, DEFAULT_EXPORT_OPTIONS, FILM_PROFILES } from '../constants';
import type { DocumentTab, Roll, WorkspaceDocument } from '../types';
import { fitStartupTone } from '../utils/rawImport';
import { refitTone } from '../utils/presetRecipe';
import { _clearToastsForTesting, getToasts } from '../utils/toastStore';
import { useRollMatching } from './useRollMatching';

const color = FILM_PROFILES.find((profile) => profile.id === 'generic-color')!;
const toneRange = { low: 0.3, high: 1.3 };
const startupTone = fitStartupTone(toneRange);

function makeTab(id: string, change: Partial<WorkspaceDocument> = {}, green = 100, source: 'outer-border' | 'in-frame' = 'outer-border'): DocumentTab {
  const sample = { r: 95, g: green, b: 85 };
  const settings = refitTone({ ...createDefaultSettings(), fittedTone: { exposure: 0, blackPoint: 0 } }, startupTone);
  const document: WorkspaceDocument = {
    id,
    source: { id, name: `${id}.nef`, mime: 'image/x-raw-rgba', extension: '.nef', size: 1, width: 4, height: 3 },
    previewLevels: [], settings, colorManagement: DEFAULT_COLOR_MANAGEMENT,
    estimatedFilmBase: { sample, source, confidence: source === 'in-frame' ? 0.5 : 0.9, rejectedCandidates: 0, clamped: false },
    estimatedFilmBaseSample: sample,
    estimatedDensityBalance: { scaleR: 1.4, scaleG: 1, scaleB: 0.7, source: 'camera-measured' },
    estimatedFlare: [0, 0, 0], startupTone, toneRange,
    profileId: color.id, labStyleId: null, rollId: 'roll', exportOptions: DEFAULT_EXPORT_OPTIONS,
    histogram: null, renderRevision: 0, status: 'ready', dirty: false, ...change,
  };
  return { id, document, rollId: 'roll', historyStack: [{ settings, labStyleId: null }], historyIndex: 0, zoom: 'fit', pan: { x: 0, y: 0 }, sidebarScrollTop: 0 };
}

function setup(tabs: DocumentTab[]) {
  const tabsRef = { current: tabs };
  const roll = { id: 'roll', name: 'Ani' } as Roll;
  const worker = { applyFilmBaseEstimate: vi.fn(async () => undefined) };
  const pictureFrame = vi.fn(async () => undefined);
  const { result } = renderHook(() => useRollMatching({
    tabsRef,
    workerClientRef: { current: worker as never },
    profilesById: new Map(FILM_PROFILES.map((profile) => [profile.id, profile])),
    fallbackProfile: color,
    updateTabById: (id, updater) => { tabsRef.current = tabsRef.current.map((tab) => (tab.id === id ? updater(tab) : tab)); },
    getRollById: (id) => (id === 'roll' ? roll : null),
    updateRoll: (_, updates) => { Object.assign(roll, updates); },
    pictureFrame,
    invalidatePreview: vi.fn(),
  }));
  const get = (id: string) => tabsRef.current.find((tab) => tab.id === id)!;
  return { result, get, roll, worker, pictureFrame };
}
const clear = () => [makeTab('a'), makeTab('b'), makeTab('c')];

describe('useRollMatching', () => {
  beforeEach(() => _clearToastsForTesting());

  it('matches a frame without clear film, says so, and undoes it', async () => {
    const view = setup([...clear(), makeTab('bare', {}, 80, 'in-frame')]);
    const before = view.get('bare');
    await act(() => view.result.current.matchOpenedFrames(['a', 'b', 'c', 'bare']));

    const { document, historyStack } = view.get('bare');
    expect(document.estimatedFilmBase).toMatchObject({ source: 'roll' });
    expect(document.estimatedFilmBase!.sample.g).toBeCloseTo(100, 1);
    expect(document.settings.exposure).not.toBe(before.document.settings.exposure);
    expect(historyStack[0].settings).toEqual(document.settings);
    expect(document.dirty).toBe(false);
    expect(getToasts()[0]).toMatchObject({ title: 'Matched 4 frames of Ani', message: expect.stringContaining('3 of 4 frames') });

    await act(async () => { getToasts()[0].action!.run(); await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    expect(view.get('bare')).toEqual({ ...before, document: { ...before.document, rollMatch: null, rawImportProfile: undefined } });
    expect(view.roll.keepFramesSeparate).toBe(true);

    // Frames opened later do not bring it back; asking for it does.
    await act(() => view.result.current.matchOpenedFrames(['bare']));
    expect(view.get('bare').document.rollMatch).toBeNull();
    await act(async () => { await view.result.current.matchRoll('roll'); });
    expect(view.get('bare').document.estimatedFilmBase!.source).toBe('roll');
  });

  it('follows the frame chosen as reference, and forgets it again', async () => {
    const cool = makeTab('cool', { estimatedDensityBalance: { scaleR: 1, scaleG: 1, scaleB: 0.7, source: 'camera-measured' } });
    const view = setup([...clear(), makeTab('d'), makeTab('e'), cool]);
    const red = () => view.get('a').document.estimatedDensityBalance!.scaleR;
    await act(async () => { await view.result.current.setRollReference('roll', 'cool'); });
    expect(view.roll.referenceFrame).toBe('cool.nef');
    expect(red()).toBeCloseTo(1.2, 5);
    expect(getToasts().at(-1)!.message).toContain('follow cool.nef');
    await act(async () => { await view.result.current.setRollReference('roll', null); });
    expect(red()).toBeCloseTo(1.4, 5);
  });

  it('never replaces a film base the user picked', async () => {
    const picked = makeTab('picked', {}, 80, 'in-frame');
    picked.document.settings = { ...picked.document.settings, filmBaseSample: { r: 1, g: 2, b: 3 }, filmBaseSampleSource: 'manual' };
    const view = setup([...clear(), picked]);
    await act(async () => { await view.result.current.matchRoll('roll'); });
    expect(view.get('picked')).toBe(picked);
  });

  it('leaves edited and reopened frames alone when other frames open', async () => {
    const edited = makeTab('edited', { dirty: true }, 80, 'in-frame');
    const reopened = makeTab('reopened', { toneRange: null }, 80, 'in-frame');
    const earlier = makeTab('earlier', {}, 80, 'in-frame');
    const view = setup([...clear(), edited, reopened, earlier]);
    await act(() => view.result.current.matchOpenedFrames(['a', 'b', 'c', 'edited', 'reopened']));
    expect([view.get('edited'), view.get('reopened'), view.get('earlier')]).toEqual([edited, reopened, earlier]);
  });

  it('keeps the exposure the user added when they ask for matching', async () => {
    const edited = makeTab('edited', { dirty: true }, 80, 'in-frame');
    edited.document.settings = { ...edited.document.settings, exposure: edited.document.settings.exposure + 9 };
    const view = setup([...clear(), edited]);
    await act(async () => { await view.result.current.matchRoll('roll'); });
    const { settings, startupTone: fitted } = view.get('edited').document;
    expect(settings.exposure).toBe(fitted!.exposure + 9);
  });

  it('pictures a new frame with the roll so far, and a saved edit as it was', async () => {
    const view = setup([...clear(), makeTab('new', {}, 80, 'in-frame'), makeTab('saved', {}, 80, 'in-frame')]);
    await act(() => view.result.current.pictureOpenedFrame(view.get('new').document));
    await act(() => view.result.current.pictureOpenedFrame(view.get('saved').document, true));
    expect(view.pictureFrame.mock.calls.map(([document]: unknown[]) => (document as WorkspaceDocument).estimatedFilmBase!.source)).toEqual(['roll', 'in-frame']);
    // The final pass changes nothing visible, so it is not pictured twice.
    await act(() => view.result.current.matchOpenedFrames(['new']));
    expect(view.pictureFrame).toHaveBeenCalledTimes(2);
  });
});
