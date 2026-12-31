import { describe, expect, it } from 'vitest';
import type { CaptureSetup } from '../types';
import { describeSetup, type FlatFieldReference, getCaptureSetup, isSameSetup, matchFlatField, UNKNOWN_SETUP } from './matchFlatField';

const macro: CaptureSetup = { camera: 'Nikon Z f', lens: '60mm f/2.8', focalMm: 60, aperture: 11 };
const roll: CaptureSetup = { camera: 'Nikon Z f', lens: null, focalMm: 50, aperture: 1.8 };
const reference = (id: string, setup: CaptureSetup, width = 6048) => ({
  id, revision: 1, setup, profile: { name: `${id}.nef`, width, height: 4032 },
}) as FlatFieldReference;
const scan = (setup: CaptureSetup) => ({ width: 6048, height: 4032, setup });

describe('matchFlatField', () => {
  it('applies the reference of the same setup and leaves another setup alone', () => {
    const references = [reference('macro', macro)];
    expect(matchFlatField(references, scan(macro))).toEqual({ kind: 'match', reference: references[0], unnamedLens: false });
    expect(matchFlatField(references, scan(roll))).toEqual({ kind: 'mismatch', closest: references[0], differs: ['lens', 'focalMm', 'aperture'] });
  });

  it('says when no lens name was there to compare', () => {
    expect(matchFlatField([reference('macro', macro), reference('roll', roll)], scan(roll))).toMatchObject({ kind: 'match', reference: { id: 'roll' }, unnamedLens: true });
  });

  it('asks between duplicates', () => {
    expect(matchFlatField([reference('a', macro), reference('b', macro)], scan(macro))).toMatchObject({ kind: 'ask', candidates: [{ id: 'a' }, { id: 'b' }] });
  });

  it('does not take a missing value for an equal one', () => {
    expect(isSameSetup(macro, { ...macro, lens: null })).toBe(false);
    expect(isSameSetup({ ...macro, aperture: null }, { ...macro, aperture: null })).toBe(true);
    expect(matchFlatField([reference('macro', macro)], scan({ ...macro, aperture: null }))).toMatchObject({ kind: 'mismatch', differs: ['aperture'] });
  });

  it('compares apertures in thirds of a stop', () => {
    expect(isSameSetup(macro, { ...macro, aperture: 11.3 })).toBe(true);
    expect(isSameSetup(macro, { ...macro, aperture: 10 })).toBe(false);
    expect(isSameSetup({ ...roll, aperture: 1.8 }, { ...roll, aperture: 1.78 })).toBe(true);
    expect(isSameSetup({ ...roll, aperture: 1.8 }, { ...roll, aperture: 2 })).toBe(false);
  });

  it('uses a 1.4 reference for every scan of its size, after those that match', () => {
    const old = reference('old', UNKNOWN_SETUP);
    expect(matchFlatField([old], scan(roll))).toEqual({ kind: 'unknown-setup', reference: old });
    expect(matchFlatField([old, reference('roll', roll)], scan(roll))).toMatchObject({ kind: 'match', reference: { id: 'roll' } });
  });

  it('never proposes a reference of another size', () => {
    expect(matchFlatField([reference('small', macro, 3000)], scan(macro))).toEqual({ kind: 'other-size' });
    expect(matchFlatField([], scan(macro))).toEqual({ kind: 'none' });
  });

  it('offers the closest reference when none matches', () => {
    const references = [reference('roll', roll), reference('macro', macro)];
    expect(matchFlatField(references, scan({ ...macro, aperture: 8 }))).toMatchObject({ closest: { id: 'macro' }, differs: ['aperture'] });
  });

  it('reads zero as missing and describes a setup', () => {
    expect(getCaptureSetup({ camera: ' Nikon Z f ', optics: { lens: '', focalLength: 0, aperture: 0 } })).toEqual({ camera: 'Nikon Z f', lens: null, focalMm: null, aperture: null });
    expect(getCaptureSetup({})).toEqual(UNKNOWN_SETUP);
    expect(describeSetup(roll)).toBe('Nikon Z f · no lens name · 50 mm · f/1.8');
    expect(describeSetup(UNKNOWN_SETUP)).toBe('Unknown setup');
  });
});
