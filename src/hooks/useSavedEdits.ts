import { useCallback, useEffect, useRef } from 'react';
import type { DocumentTab, WorkspaceDocument } from '../types';
import { appendDiagnostic } from '../utils/diagnostics';
import { captureScanEdit, deleteScanEdit, forgetScanEdits, getEditKey, saveScanEdit } from '../utils/editStore';
import { isDesktopShell } from '../utils/fileBridge';
import { isSameEdit } from '../utils/sessionStore';

const SAVE_INTERVAL_MS = 500;

interface Tracked {
  /** The document whose edit is stored, or null when it still has to be. */
  saved: WorkspaceDocument | null;
  hasRecord: boolean;
}

interface Options {
  tabs: DocumentTab[];
  formatError: (error: unknown) => string;
}

/**
 * Remembers the edit of each scan after its frame is closed. Desktop only: a
 * browser gives a file no lasting path. An untouched scan has no record, so it
 * always gets the best analysis of the version that opens it.
 */
export function useSavedEdits({ tabs, formatError }: Options) {
  const latest = useRef(tabs);
  latest.current = tabs;
  const tracked = useRef(new Map<string, Tracked>());
  const timer = useRef<number | null>(null);
  const reportedFailure = useRef(false);

  const report = useCallback((error: unknown) => {
    if (reportedFailure.current) return;
    reportedFailure.current = true;
    appendDiagnostic({ level: 'error', code: 'EDIT_SAVE_FAILED', message: formatError(error) });
  }, [formatError]);

  /** Stores an edit now. False when it could not be kept. */
  const keepEdit = useCallback(async (document: WorkspaceDocument): Promise<boolean> => {
    const entry = tracked.current.get(document.id);
    const record = entry && document.dirty ? captureScanEdit(document) : null;
    if (!entry || !record) return !document.dirty;
    if (entry.saved && isSameEdit(entry.saved, document)) return true;
    entry.hasRecord = true;
    try {
      await saveScanEdit(record, new Set(latest.current.flatMap((tab) => tab.document.source.nativePath ?? []).map((path) => getEditKey(path))));
      // A reset or "forget" in the meantime came later and counts.
      if (entry.hasRecord) entry.saved = document;
      return true;
    } catch (error) {
      report(error);
      return false;
    }
  }, [report]);

  const flush = useCallback(async () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    await Promise.all(latest.current.map((tab) => keepEdit(tab.document)));
  }, [keepEdit]);

  useEffect(() => {
    if (!isDesktopShell()) return;
    const open = new Set(tabs.map((tab) => tab.id));
    tracked.current.forEach((_, id) => { if (!open.has(id)) tracked.current.delete(id); });
    let needsSave = false;
    for (const { document } of tabs) {
      const { nativePath } = document.source;
      // Until it has been read, a frame only has placeholder settings.
      if (!nativePath || document.status === 'loading') continue;
      let entry = tracked.current.get(document.id);
      if (!entry) {
        const restored = Boolean(document.restoredEdit);
        entry = { saved: restored ? document : null, hasRecord: restored };
        tracked.current.set(document.id, entry);
      }
      if (document.dirty) {
        needsSave ||= !entry.saved || !isSameEdit(entry.saved, document);
      } else if (entry.hasRecord) {
        entry.hasRecord = false;
        entry.saved = null;
        deleteScanEdit(nativePath).catch(report);
      }
    }
    // Saves at a steady pace instead of waiting for a pause in the editing.
    if (needsSave) timer.current ??= window.setTimeout(() => void flush(), SAVE_INTERVAL_MS);
  }, [flush, report, tabs]);

  useEffect(() => {
    const flushWhenHidden = () => { if (window.document.visibilityState === 'hidden') void flush(); };
    window.document.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      window.document.removeEventListener('visibilitychange', flushWhenHidden);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
  }, [flush]);

  /** Frames that are open keep their edit and are remembered again when it changes or they close. */
  const forgetEdits = useCallback(async () => {
    tracked.current.forEach((entry) => {
      entry.hasRecord = false;
      entry.saved = null;
    });
    await forgetScanEdits();
  }, []);

  return { keepEdit, flush, forgetEdits };
}
