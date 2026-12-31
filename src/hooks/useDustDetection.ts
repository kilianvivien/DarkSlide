import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { resolveDustRemovalSettings } from '../constants';
import type { DocumentTab, FilmProfile, WorkspaceDocument } from '../types';
import { formatError } from '../utils/appHelpers';
import { withDetectedMarks } from '../utils/dustReview';
import type { ImageWorkerClient } from '../utils/imageWorkerClient';
import { useEvent } from './useEvent';

type Options = {
  tabsRef: RefObject<DocumentTab[]>;
  workerClientRef: RefObject<ImageWorkerClient | null>;
  activeDocument: WorkspaceDocument | null;
  getFilmType: (document: WorkspaceDocument) => FilmProfile['filmType'];
  updateTabById: (tabId: string, updater: (tab: DocumentTab) => DocumentTab) => void;
  /** Records the frame on screen as an undo step. */
  recordUndoStep: (document: WorkspaceDocument) => void;
  showNotice: (message: string) => void;
};

const settingsOf = (document: WorkspaceDocument) => resolveDustRemovalSettings(document.settings.dustRemoval);

function autoKey(document: WorkspaceDocument) {
  const { autoDetectMode, autoSensitivity, autoMaxRadius } = settingsOf(document);
  // Another flat field changes the pixels that are searched.
  return [autoDetectMode, autoSensitivity, autoMaxRadius, document.flatField?.id, document.flatField?.revision].join(':');
}

const hasAutoMarks = (document: Pick<WorkspaceDocument, 'settings'>) => (
  document.settings.dustRemoval?.marks.some((mark) => mark.source === 'auto') ?? false
);

/** Looks for dust when asked, and once per frame when the frame asks for it. */
export function useDustDetection({
  tabsRef, workerClientRef, activeDocument, getFilmType, updateTabById, recordUndoStep, showNotice,
}: Options) {
  // The search settings each frame was last searched with by itself.
  const searchedWith = useRef(new Map<string, string>());
  const running = useRef(new Map<string, Promise<WorkspaceDocument>>());
  const [runningIds, setRunningIds] = useState<string[]>([]);

  const detect = useCallback((document: WorkspaceDocument, automatic: boolean) => {
    const current = running.current.get(document.id);
    if (current) return current;
    const worker = workerClientRef.current;
    if (!worker) return Promise.resolve(document);

    const search = async () => {
      const dust = settingsOf(document);
      const marks = await worker.detectDust({
        documentId: document.id,
        settings: document.settings,
        filmType: getFilmType(document),
        sensitivity: dust.autoSensitivity,
        maxRadius: dust.autoMaxRadius,
        mode: dust.autoDetectMode,
      });
      const latest = tabsRef.current.find((tab) => tab.id === document.id)?.document;
      if (!latest) return document;
      const withMarks = <T extends Pick<WorkspaceDocument, 'settings'>>(entry: T): T => ({
        ...entry, settings: { ...entry.settings, dustRemoval: withDetectedMarks(settingsOf(entry as unknown as WorkspaceDocument), marks) },
      });
      if (!automatic) recordUndoStep(latest);
      updateTabById(document.id, (tab) => ({
        ...tab,
        // A search the frame did by itself is not an edit, so undoing an edit must keep its marks.
        ...(automatic ? { historyStack: tab.historyStack.map((entry) => (hasAutoMarks(entry) ? entry : withMarks(entry))) } : {}),
        document: { ...withMarks(tab.document), ...(automatic ? {} : { dirty: true }) },
      }));
      const found = withMarks(latest);
      if (!automatic && !hasAutoMarks(found)) showNotice('No dust or hairs found on this frame.');
      return found;
    };
    const job = search().finally(() => {
      running.current.delete(document.id);
      setRunningIds(Array.from(running.current.keys()));
    });
    running.current.set(document.id, job);
    setRunningIds(Array.from(running.current.keys()));
    return job;
  }, [getFilmType, recordUndoStep, showNotice, tabsRef, updateTabById, workerClientRef]);

  /** The frame with its automatic marks, searching first if that was never done. */
  const withAutoDust = useCallback(async (document: WorkspaceDocument) => {
    if (!settingsOf(document).autoEnabled) return document;
    const key = autoKey(document);
    const before = searchedWith.current.get(document.id);
    const pending = running.current.get(document.id);
    if (pending) return pending;
    if (before === key) return document;
    searchedWith.current.set(document.id, key);
    // A reopened edit brings its marks along.
    if (before === undefined && hasAutoMarks(document)) return document;
    return detect(document, true);
  }, [detect]);

  const detectNow = useEvent(() => {
    if (!activeDocument) return;
    searchedWith.current.set(activeDocument.id, autoKey(activeDocument));
    detect(activeDocument, false).catch((error: unknown) => showNotice(formatError(error)));
  });

  const isDetecting = activeDocument !== null && runningIds.includes(activeDocument.id);
  useEffect(() => {
    if (!activeDocument || activeDocument.status === 'loading' || isDetecting) return;
    withAutoDust(activeDocument).catch((error: unknown) => showNotice(formatError(error)));
  }, [activeDocument, isDetecting, showNotice, withAutoDust]);

  return { detectNow, isDetecting, withAutoDust };
}
