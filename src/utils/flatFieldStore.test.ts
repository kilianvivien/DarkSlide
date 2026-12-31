import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureSetup } from '../types';
import type { FlatFieldProfile } from './flatField';
import { rememberFlatFieldAnswer } from './flatFieldAnswers';
import {
  addFlatFieldReference, decideFlatField, findFlatField, getFlatFieldState, removeFlatFieldReference, replaceFlatFieldReference,
  resetFlatFieldStoreForTests, setFlatFieldEnabled, subscribeFlatField, toFlatFieldChoice,
} from './flatFieldStore';
import { UNKNOWN_SETUP } from './matchFlatField';

const profile: FlatFieldProfile = {
  version: 1, name: 'flat.nef', width: 6048, height: 4032, gridWidth: 2, gridHeight: 2,
  gains: new Array(12).fill(1.1), maxCorrectionStops: 0.14, createdAt: 1,
};
const setup: CaptureSetup = { camera: 'Nikon Z f', lens: '60mm f/2.8', focalMm: 60, aperture: 11 };
const scan = { width: 6048, height: 4032, setup };
const V1 = 'darkslide_flat_field_v1';

describe('flatFieldStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetFlatFieldStoreForTests();
  });

  it('corrects nothing until a reference is added', () => {
    expect(getFlatFieldState()).toEqual({ enabled: false, references: [] });
    expect(decideFlatField(scan)).toEqual({ reference: null, match: null });
  });

  it('keeps references across reloads and tells its listeners', () => {
    const listener = vi.fn();
    subscribeFlatField(listener);
    addFlatFieldReference(profile, setup);
    const before = getFlatFieldState();
    resetFlatFieldStoreForTests();
    expect(getFlatFieldState()).toEqual(before);
    expect(decideFlatField(scan)).toMatchObject({ reference: { profile, setup }, match: { kind: 'match' } });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('takes over the reference of 1.4 with its switch, and leaves the entry for 1.4', () => {
    for (const enabled of [true, false]) {
      window.localStorage.clear();
      resetFlatFieldStoreForTests();
      const old = JSON.stringify({ version: 1, enabled, profile });
      window.localStorage.setItem(V1, old);
      expect(getFlatFieldState()).toMatchObject({ enabled, references: [{ profile, setup: UNKNOWN_SETUP }] });
      removeFlatFieldReference(getFlatFieldState().references[0].id);
      resetFlatFieldStoreForTests();
      // Removed for good, not taken over again.
      expect(getFlatFieldState().references).toEqual([]);
      expect(window.localStorage.getItem(V1)).toBe(old);
    }
  });

  it('lets an earlier edit win over the switch and over what matches now', () => {
    addFlatFieldReference(profile, setup);
    const used = toFlatFieldChoice(getFlatFieldState().references[0]);
    expect(decideFlatField(scan, null)).toEqual({ reference: null, match: null });
    setFlatFieldEnabled(false);
    expect(decideFlatField(scan).reference).toBeNull();
    expect(decideFlatField({ ...scan, setup: UNKNOWN_SETUP }, used).reference).toMatchObject({ profile });
  });

  it('no longer finds a reference that was replaced or removed', () => {
    addFlatFieldReference(profile, setup);
    const [{ id }] = getFlatFieldState().references;
    const first = { id, revision: 1 };
    expect(findFlatField(first)).not.toBeNull();
    replaceFlatFieldReference(id, { ...profile, name: 'newer.nef' }, setup);
    expect(findFlatField(first)).toBeNull();
    expect(findFlatField({ id, revision: 2 })?.profile.name).toBe('newer.nef');
    removeFlatFieldReference(id);
    expect(getFlatFieldState()).toEqual({ enabled: false, references: [] });
  });

  it('asks between duplicates until the user answered, for that setup only', () => {
    addFlatFieldReference(profile, setup);
    addFlatFieldReference(profile, setup);
    expect(decideFlatField(scan)).toMatchObject({ reference: null, match: { kind: 'ask' } });
    const second = getFlatFieldState().references[1];
    rememberFlatFieldAnswer(scan, toFlatFieldChoice(second));
    expect(decideFlatField(scan)).toEqual({ reference: second, match: null });
    expect(decideFlatField({ ...scan, setup: { ...setup, aperture: 8 } }).match?.kind).toBe('mismatch');
    addFlatFieldReference(profile, { ...setup, aperture: 8 });
    expect(decideFlatField(scan).match?.kind).toBe('ask');
  });

  it('ignores a damaged reference and says when nothing could be stored', () => {
    window.localStorage.setItem('darkslide_flat_field_v2', JSON.stringify({
      version: 2, enabled: true, references: [{ id: 'a', revision: 1, setup, profile: { ...profile, gains: [1, 2] } }, { id: 'b', revision: 1, setup, profile }],
    }));
    expect(getFlatFieldState().references.map(({ id }) => id)).toEqual(['b']);
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    addFlatFieldReference(profile, setup);
    full.mockRestore();
    expect(getFlatFieldState()).toMatchObject({ unsaved: true, references: [{ id: 'b' }, {}] });
  });
});
