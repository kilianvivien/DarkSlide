import { MAX_OPEN_BROWSER_RAWS, MAX_OPEN_TABS } from '../constants';
import { isDesktopShell } from './fileBridge';

const STORAGE_KEY = 'darkslide_max_resident_docs';

export const DEFAULT_MAX_RESIDENT_DOCS = 3;
// A browser gives a page much less memory than the desktop app gets.
export const DEFAULT_MAX_RESIDENT_DOCS_IN_BROWSER = 1;
export const MAX_RESIDENT_DOC_OPTIONS = [1, 2, 3, 5] as const;

export type MaxResidentDocs = typeof MAX_RESIDENT_DOC_OPTIONS[number] | null;

export function loadMaxResidentDocs(): MaxResidentDocs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'unlimited') {
      return null;
    }

    const parsed = Number(raw);
    if (MAX_RESIDENT_DOC_OPTIONS.includes(parsed as typeof MAX_RESIDENT_DOC_OPTIONS[number])) {
      return parsed as typeof MAX_RESIDENT_DOC_OPTIONS[number];
    }
  } catch {
    // Ignore storage access failures and fall back to the default.
  }

  return isDesktopShell() ? DEFAULT_MAX_RESIDENT_DOCS : DEFAULT_MAX_RESIDENT_DOCS_IN_BROWSER;
}

/** The browser's limit of open RAWs. The stored value is for tests and has no setting. */
export function loadMaxOpenRaws() {
  try {
    const stored = Number(localStorage.getItem('darkslide_max_open_raws'));
    if (Number.isInteger(stored) && stored >= 1 && stored <= MAX_OPEN_TABS) return stored;
  } catch {
    // Use the default.
  }
  return MAX_OPEN_BROWSER_RAWS;
}

export function saveMaxResidentDocs(value: MaxResidentDocs) {
  try {
    localStorage.setItem(STORAGE_KEY, value === null ? 'unlimited' : String(value));
  } catch {
    // Ignore storage access failures.
  }
}
