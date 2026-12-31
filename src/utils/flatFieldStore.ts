import type { CaptureSetup, FlatFieldChoice } from '../types';
import type { FlatFieldProfile } from './flatField';
import { decideByAnswer, forgetFlatFieldAnswers } from './flatFieldAnswers';
import { type FlatFieldMatch, type FlatFieldReference, matchFlatField, UNKNOWN_SETUP } from './matchFlatField';

// Flat-field references belong to capture setups (camera, lens, aperture, light
// source), not to documents, so they live in their own store. Everything that
// opens a RAW asks it, which keeps import, batch export and contact sheets in
// step. A gain map takes about 60 KB of the 5 MB that localStorage holds.
const STORAGE_KEY = 'darkslide_flat_field_v2';
// Never changed here, so that going back to 1.4 finds its reference.
const V1_STORAGE_KEY = 'darkslide_flat_field_v1';
const V1_REFERENCE_ID = 'from-1.4';

export interface FlatFieldState {
  /** Whether scans that are opened from now on get a matching reference. */
  enabled: boolean;
  references: FlatFieldReference[];
  /** Set when the last change could not be stored. */
  unsaved?: true;
}

const EMPTY_STATE: FlatFieldState = { enabled: false, references: [] };

let state: FlatFieldState | null = null;
const listeners = new Set<() => void>();

// The worker bundle imports this module through rawImport and has no window.
function getStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isValidProfile(value: unknown): value is FlatFieldProfile {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Partial<FlatFieldProfile>;
  return profile.version === 1
    && typeof profile.name === 'string'
    && Number.isInteger(profile.width) && profile.width! > 0
    && Number.isInteger(profile.height) && profile.height! > 0
    && Number.isInteger(profile.gridWidth) && profile.gridWidth! > 1
    && Number.isInteger(profile.gridHeight) && profile.gridHeight! > 1
    && Array.isArray(profile.gains)
    && profile.gains.length === profile.gridWidth! * profile.gridHeight! * 3
    && profile.gains.every((gain) => typeof gain === 'number' && Number.isFinite(gain) && gain > 0)
    && typeof profile.maxCorrectionStops === 'number'
    && typeof profile.createdAt === 'number';
}

function isValidReference(value: unknown): value is FlatFieldReference {
  const reference = value as Partial<FlatFieldReference> | null | undefined;
  const setup = reference?.setup as Partial<CaptureSetup> | undefined;
  return typeof reference?.id === 'string'
    && Number.isInteger(reference.revision)
    && isValidProfile(reference.profile)
    && Boolean(setup)
    && [setup!.camera, setup!.lens].every((name) => name === null || typeof name === 'string')
    && [setup!.focalMm, setup!.aperture].every((number) => number === null || (typeof number === 'number' && number > 0));
}

function readStored(storage: Storage, key: string) {
  try {
    return JSON.parse(storage.getItem(key) ?? 'null') as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

function load(): FlatFieldState {
  const storage = getStorage();
  if (!storage) return EMPTY_STATE;
  const stored = readStored(storage, STORAGE_KEY);
  if (stored?.version === 2 && Array.isArray(stored.references)) {
    return { enabled: stored.enabled === true, references: stored.references.filter(isValidReference) };
  }
  const old = readStored(storage, V1_STORAGE_KEY);
  if (old?.version !== 1 || !isValidProfile(old.profile)) return EMPTY_STATE;
  return save({
    enabled: old.enabled === true,
    references: [{ id: V1_REFERENCE_ID, revision: 1, profile: old.profile, setup: UNKNOWN_SETUP }],
  });
}

function save({ enabled, references }: FlatFieldState): FlatFieldState {
  try {
    getStorage()?.setItem(STORAGE_KEY, JSON.stringify({ version: 2, enabled, references }));
    return { enabled, references };
  } catch {
    // Storage full or unavailable: the references still work until the app closes.
    return { enabled, references, unsaved: true };
  }
}

export function getFlatFieldState(): FlatFieldState {
  if (!state) state = load();
  return state;
}

function update(next: FlatFieldState) {
  state = save(next);
  listeners.forEach((listener) => listener());
}

export function addFlatFieldReference(profile: FlatFieldProfile, setup: CaptureSetup) {
  forgetFlatFieldAnswers();
  update({ enabled: true, references: [...getFlatFieldState().references, { id: crypto.randomUUID(), revision: 1, profile, setup }] });
}

/** A newer picture for a reference. Edits made with the older one are told when they open. */
export function replaceFlatFieldReference(id: string, profile: FlatFieldProfile, setup: CaptureSetup) {
  forgetFlatFieldAnswers();
  const { enabled, references } = getFlatFieldState();
  update({ enabled, references: references.map((item) => (item.id === id ? { id, revision: item.revision + 1, profile, setup } : item)) });
}

export function removeFlatFieldReference(id: string) {
  forgetFlatFieldAnswers();
  const { enabled, references } = getFlatFieldState();
  const left = references.filter((item) => item.id !== id);
  update({ enabled: enabled && left.length > 0, references: left });
}

export function setFlatFieldEnabled(enabled: boolean) {
  const { references } = getFlatFieldState();
  if (references.length > 0) update({ enabled, references });
}

export const toFlatFieldChoice = (reference: FlatFieldReference | null): FlatFieldChoice | null => (
  reference && { id: reference.id, revision: reference.revision }
);
export const isSameFlatField = (left: FlatFieldChoice | null | undefined, right: FlatFieldChoice | null | undefined) => (
  left?.id === right?.id && left?.revision === right?.revision
);

/** The reference exactly as it was chosen, or null when it was removed or replaced. */
export function findFlatField(choice: FlatFieldChoice | null | undefined): FlatFieldReference | null {
  return getFlatFieldState().references.find((reference) => isSameFlatField(reference, choice)) ?? null;
}

export interface ScanCapture { width: number; height: number; setup: CaptureSetup }

/** What a scan is corrected with, and why. `match` is null when it was already decided. */
export interface FlatFieldDecision { reference: FlatFieldReference | null; match: FlatFieldMatch | null }

/**
 * `wanted` comes from an earlier edit and wins over everything, also over the
 * switch in Settings: null means without correction, undefined that nothing
 * was decided yet.
 */
export function decideFlatField(scan: ScanCapture, wanted?: FlatFieldChoice | null): FlatFieldDecision {
  if (wanted !== undefined) return { reference: findFlatField(wanted), match: null };
  const { enabled, references } = getFlatFieldState();
  if (!enabled) return { reference: null, match: null };
  const answer = decideByAnswer(scan);
  if (answer !== undefined) return { reference: findFlatField(answer), match: null };
  const match = matchFlatField(references, scan);
  return { reference: match.kind === 'match' || match.kind === 'unknown-setup' ? match.reference : null, match };
}

export function subscribeFlatField(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetFlatFieldStoreForTests() {
  state = null;
  forgetFlatFieldAnswers();
  listeners.clear();
}
