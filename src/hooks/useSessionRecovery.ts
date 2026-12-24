import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocumentTab } from '../types';
import { appendDiagnostic } from '../utils/diagnostics';
import { isDesktopShell, openImageFileByPath, openImageFolder } from '../utils/fileBridge';
import {
  captureSession, deleteSession, loadPreviousSessions, relocateFrames, saveSession, type SavedFrame, type SavedSession,
} from '../utils/sessionStore';

const SAVE_INTERVAL_MS = 500;

export interface MissingFrame {
  frame: SavedFrame;
  reason: string;
}

interface Options {
  tabs: DocumentTab[];
  activeTabId: string | null;
  setActiveTabId: (id: string) => void;
  importFile: (
    file: File, path: string, size: number, position: { index: number; total: number }, saved: SavedFrame,
  ) => Promise<string | null>;
  formatError: (error: unknown) => string;
}

/**
 * Keeps the open frames and their edits on disk, and reopens them after a quit
 * or a crash. Desktop only: a browser cannot read a file again by its path.
 */
export function useSessionRecovery({ tabs, activeTabId, setActiveTabId, importFile, formatError }: Options) {
  const [sessionId] = useState(() => crypto.randomUUID());
  const [sessions, setSessions] = useState<SavedSession[]>([]);
  const [missing, setMissing] = useState<{ session: SavedSession; frames: MissingFrame[] } | null>(null);
  const latest = useRef({ tabs, activeTabId });
  latest.current = { tabs, activeTabId };
  const restoring = useRef(false);
  const timer = useRef<number | null>(null);
  const hasSaved = useRef(false);
  const reportedFailure = useRef(false);

  const flush = useCallback(async () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    // Until a restore ends, the saved session is the only complete copy.
    if (!isDesktopShell() || restoring.current) return;
    const session = captureSession(sessionId, latest.current.tabs, latest.current.activeTabId);
    if (session.frames.length === 0 && !hasSaved.current) return;
    try {
      await saveSession(session);
      hasSaved.current = session.frames.length > 0;
    } catch (error) {
      if (!reportedFailure.current) {
        reportedFailure.current = true;
        appendDiagnostic({ level: 'error', code: 'SESSION_SAVE_FAILED', message: formatError(error) });
      }
    }
  }, [formatError, sessionId]);

  useEffect(() => {
    // Saves at a steady pace instead of waiting for a pause in the editing.
    timer.current ??= window.setTimeout(() => void flush(), SAVE_INTERVAL_MS);
  }, [activeTabId, flush, tabs]);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);

  useEffect(() => {
    if (!isDesktopShell()) return;
    loadPreviousSessions(sessionId).then(setSessions).catch((error: unknown) => {
      appendDiagnostic({ level: 'error', code: 'SESSION_LOAD_FAILED', message: formatError(error) });
    });
  }, [formatError, sessionId]);

  const forget = useCallback(async (session: SavedSession) => {
    setSessions((current) => current.filter((item) => item.id !== session.id));
    setMissing((current) => (current?.session.id === session.id ? null : current));
    await deleteSession(session.id).catch(() => undefined);
  }, []);

  const restore = useCallback(async (session: SavedSession, frames = session.frames) => {
    if (restoring.current) return;
    restoring.current = true;
    setMissing(null);
    const notOpened: MissingFrame[] = [];
    let opened = 0;
    let activeId: string | null = null;
    try {
      for (const [index, frame] of frames.entries()) {
        try {
          const file = await openImageFileByPath(frame.path);
          const id = file && await importFile(file.file, frame.path, file.size, { index, total: frames.length }, frame);
          if (!id) throw new Error('DarkSlide could not open this scan.');
          opened += 1;
          if (frame.path === session.activePath || activeId === null) activeId = id;
        } catch (error) {
          notOpened.push({ frame, reason: formatError(error) });
        }
      }
    } finally {
      restoring.current = false;
    }
    if (activeId) setActiveTabId(activeId);
    appendDiagnostic({ level: 'info', code: 'SESSION_RESTORED', message: `${opened} of ${frames.length}` });

    // The reopened frames now belong to this session. Save it before giving up
    // the old copy, and keep that copy for the scans that are still missing.
    await new Promise((resolve) => { window.setTimeout(resolve, 0); });
    await flush();
    if (notOpened.length === 0) return forget(session);
    const rest = { ...session, frames: notOpened.map((item) => item.frame) };
    setSessions((current) => current.map((item) => (item.id === session.id ? rest : item)));
    setMissing({ session: rest, frames: notOpened });
    await saveSession(rest).catch(() => undefined);
  }, [flush, forget, formatError, importFile, setActiveTabId]);

  const locateMissing = useCallback(async () => {
    if (!missing) return;
    const files = await openImageFolder();
    if (files.length === 0) return;
    const found = relocateFrames(
      missing.session.frames,
      files.map((entry) => ({ path: entry.path, name: entry.file.name, size: entry.size })),
    );
    await restore({ ...missing.session, frames: found });
  }, [missing, restore]);

  return {
    previousSessions: sessions,
    missing,
    restore,
    forget,
    flush,
    locateMissing,
    retryMissing: useCallback(() => (missing ? restore(missing.session) : undefined), [missing, restore]),
    keepMissing: useCallback(() => setMissing(null), []),
  };
}
