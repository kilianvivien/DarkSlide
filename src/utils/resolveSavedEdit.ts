import type { SavedScanEdit } from './editStore';

/** Which edit a scan opens with. `none` leaves a settings file to its own question. */
export type SavedEditChoice =
  | { use: 'none' }
  | { use: 'remembered'; hasSettingsFile: boolean }
  | { use: 'settings-file' }
  | { use: 'ask'; unknown: 'scan-date' | 'settings-file-date' };

/**
 * Decides between the edit DarkSlide remembers for a path and the settings file
 * beside the scan. The two are never mixed. An edit chosen by opening a previous
 * session does not come here: it always wins.
 */
export function resolveSavedEdit(
  remembered: Pick<SavedScanEdit, 'size' | 'modifiedMs' | 'savedAt'> | null,
  scan: { size: number; modifiedMs: number | null },
  settingsFile: { createdAt: string } | null,
): SavedEditChoice {
  if (!remembered || remembered.size !== scan.size) return { use: 'none' };
  if (remembered.modifiedMs === null || scan.modifiedMs === null) return { use: 'ask', unknown: 'scan-date' };
  if (remembered.modifiedMs !== scan.modifiedMs) return { use: 'none' };
  if (!settingsFile) return { use: 'remembered', hasSettingsFile: false };
  const createdAt = Date.parse(settingsFile.createdAt);
  if (!Number.isFinite(createdAt)) return { use: 'ask', unknown: 'settings-file-date' };
  return createdAt > remembered.savedAt ? { use: 'settings-file' } : { use: 'remembered', hasSettingsFile: true };
}
