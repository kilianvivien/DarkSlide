import type { CaptureSetup, RawDecodeResult } from '../types';
import type { FlatFieldProfile } from './flatField';

// Decides which flat-field reference suits a scan. The falloff a reference
// records belongs to one camera, lens, focal length and aperture: at f/11 most
// lenses light the frame evenly, at f/1.8 hardly any does.

export interface FlatFieldReference {
  id: string;
  /** Goes up when the picture behind it is replaced. */
  revision: number;
  profile: FlatFieldProfile;
  /** All unknown for the reference taken over from 1.4. */
  setup: CaptureSetup;
}

export type SetupField = keyof CaptureSetup;

export type FlatFieldMatch =
  | { kind: 'none' }
  /** The lens is not named on either side, so another one could pass for it. */
  | { kind: 'match'; reference: FlatFieldReference; unnamedLens: boolean }
  | { kind: 'ask'; candidates: FlatFieldReference[] }
  | { kind: 'mismatch'; closest: FlatFieldReference; differs: SetupField[] }
  /** From 1.4, which only compared the size. */
  | { kind: 'unknown-setup'; reference: FlatFieldReference }
  | { kind: 'other-size' };

export const UNKNOWN_SETUP: CaptureSetup = { camera: null, lens: null, focalMm: null, aperture: null };

const FIELDS: SetupField[] = ['camera', 'lens', 'focalMm', 'aperture'];
const known = (value: number | null | undefined) => (value && Number.isFinite(value) && value > 0 ? value : null);

export function getCaptureSetup({ camera, optics }: Pick<RawDecodeResult, 'camera' | 'optics'>): CaptureSetup {
  return {
    camera: camera?.trim() || null,
    lens: optics?.lens?.trim() || null,
    focalMm: known(optics?.focalLength),
    aperture: known(optics?.aperture),
  };
}

/** Apertures as whole thirds of a stop: cameras write f/11 as 11 or 11.3. */
const toThirds = (aperture: number) => Math.round(6 * Math.log2(aperture));
const plain = (name: string) => name.toLowerCase().replace(/\s+/g, ' ').trim();

function agrees(field: SetupField, left: CaptureSetup, right: CaptureSetup) {
  if (left[field] === null || right[field] === null) return left[field] === right[field];
  if (field === 'aperture') return toThirds(left.aperture!) === toThirds(right.aperture!);
  if (field === 'focalMm') return Math.abs(left.focalMm! - right.focalMm!) <= 0.5;
  return plain(left[field]!) === plain(right[field]!);
}

export const getSetupDifferences = (left: CaptureSetup, right: CaptureSetup) => FIELDS.filter((field) => !agrees(field, left, right));
export const isSameSetup = (left: CaptureSetup, right: CaptureSetup) => getSetupDifferences(left, right).length === 0;
export const isUnknownSetup = (setup: CaptureSetup) => FIELDS.every((field) => setup[field] === null);

export function matchFlatField(
  references: readonly FlatFieldReference[],
  scan: { width: number; height: number; setup: CaptureSetup },
): FlatFieldMatch {
  if (references.length === 0) return { kind: 'none' };
  const usable = references.filter(({ profile }) => profile.width === scan.width && profile.height === scan.height);
  if (usable.length === 0) return { kind: 'other-size' };

  const named = usable.filter(({ setup }) => !isUnknownSetup(setup));
  const same = named.filter(({ setup }) => isSameSetup(setup, scan.setup));
  if (same.length > 1) return { kind: 'ask', candidates: same };
  if (same.length === 1) return { kind: 'match', reference: same[0], unnamedLens: scan.setup.lens === null };

  const unknown = usable.filter(({ setup }) => isUnknownSetup(setup));
  if (unknown.length > 1) return { kind: 'ask', candidates: unknown };
  if (unknown.length === 1) return { kind: 'unknown-setup', reference: unknown[0] };

  const compared = named.map((reference) => ({ closest: reference, differs: getSetupDifferences(reference.setup, scan.setup) }));
  // The newest of those that are equally close.
  return { kind: 'mismatch', ...compared.reduce((best, item) => (item.differs.length <= best.differs.length ? item : best)) };
}

const trim = (value: number) => String(Math.round(value * 10) / 10);

function describeField(field: SetupField, setup: CaptureSetup) {
  if (field === 'aperture') return setup.aperture === null ? 'no aperture' : `f/${trim(setup.aperture)}`;
  if (field === 'focalMm') return setup.focalMm === null ? 'no focal length' : `${trim(setup.focalMm)} mm`;
  return setup[field] ?? (field === 'lens' ? 'no lens name' : 'no camera name');
}

/** For example "Nikon Z f · 60mm f/2.8 · 60 mm · f/11". */
export function describeSetup(setup: CaptureSetup, fields: SetupField[] = FIELDS) {
  if (isUnknownSetup(setup)) return 'Unknown setup';
  return fields.map((field) => describeField(field, setup)).join(' · ');
}
