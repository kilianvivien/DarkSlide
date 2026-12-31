import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocumentTab } from '../types';
import { isRawExtension } from '../utils/rawImport';

export interface QueuedFile {
  file: File;
  path?: string | null;
  size?: number;
}

export interface ImportQueue {
  /** Files chosen but not read yet. */
  waiting: number;
  openRaws: number;
  running: boolean;
  /** An untouched frame can make room for the next file. */
  canMakeRoom: boolean;
  add: (files: QueuedFile[]) => void;
  /** Closes the oldest untouched RAW, and says so. The queue then goes on. */
  openNext: () => void;
  /** Forgets the waiting files. The one being read still opens. */
  cancel: () => void;
}

interface ImportQueueOptions {
  tabs: DocumentTab[];
  tabsRef: React.RefObject<DocumentTab[]>;
  /** How many RAWs may be open at once. */
  limit: number;
  isRawFile: (file: File) => boolean;
  importFile: (file: File, path: string | null, size: number | undefined, position: { index: number; total: number }) => Promise<string | null>;
  closeFrame: (documentId: string) => void;
  onMadeRoom: (closedName: string) => void;
  onFramesOpened: (documentIds: string[]) => void;
  setActiveTabId: (documentId: string) => void;
}

const isRawTab = (tab: DocumentTab) => isRawExtension(tab.document.source.extension);

/**
 * Opens files one after the other, in the order they were chosen, and stops
 * when as many RAWs are open as allowed. It goes on when a frame is closed.
 */
export function useImportQueue(options: ImportQueueOptions): ImportQueue {
  const latest = useRef(options);
  useEffect(() => { latest.current = options; });
  const queue = useRef<QueuedFile[]>([]);
  const isRunning = useRef(false);
  const opened = useRef<string[]>([]);
  const done = useRef(0);
  const [state, setState] = useState({ waiting: 0, running: false });
  const { tabs, limit, isRawFile } = options;

  const publish = useCallback(() => setState({ waiting: queue.current.length, running: isRunning.current }), []);

  const run = useCallback(async () => {
    if (isRunning.current) return;
    isRunning.current = true;
    publish();
    const isFirstRun = opened.current.length === 0;
    const before = opened.current.length;
    try {
      for (let next = queue.current[0]; next; next = queue.current[0]) {
        const { limit: most, tabsRef, isRawFile: isRaw, importFile } = latest.current;
        if (isRaw(next.file) && tabsRef.current.filter(isRawTab).length >= most) break;
        queue.current.shift();
        publish();
        const position = { index: done.current, total: done.current + queue.current.length + 1 };
        done.current += 1;
        // A file that fails has told the user why; the next one still opens.
        const id = await importFile(next.file, next.path ?? null, next.size, position).catch(() => null);
        if (id) opened.current.push(id);
        // Lets a closed or failed frame leave the tabs before they are counted.
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      }
    } finally {
      isRunning.current = false;
      const { tabsRef, setActiveTabId, onFramesOpened } = latest.current;
      if (opened.current.length > before) {
        const stillOpen = opened.current.filter((id) => tabsRef.current.some((tab) => tab.id === id));
        if (isFirstRun && stillOpen.length > 1) setActiveTabId(stillOpen[0]);
        onFramesOpened(stillOpen);
      }
      if (queue.current.length === 0) {
        opened.current = [];
        done.current = 0;
      }
      publish();
    }
  }, [publish]);

  const openRaws = tabs.filter(isRawTab).length;
  // `tabs` and `state` are what may have made room.
  useEffect(() => {
    const next = queue.current[0];
    if (!state.running && next && (!isRawFile(next.file) || openRaws < limit)) void run();
  }, [isRawFile, limit, openRaws, run, state]);

  const add = useCallback((files: QueuedFile[]) => {
    queue.current.push(...files);
    publish();
  }, [publish]);

  const cancel = useCallback(() => {
    queue.current = [];
    if (!isRunning.current) {
      opened.current = [];
      done.current = 0;
    }
    publish();
  }, [publish]);

  const openNext = useCallback(() => {
    if (isRunning.current || queue.current.length === 0) return;
    const { tabsRef, closeFrame, onMadeRoom } = latest.current;
    // Never one with edits: the browser would lose them.
    const untouched = tabsRef.current.find((tab) => isRawTab(tab) && !tab.document.dirty && tab.document.status !== 'loading');
    if (!untouched) return;
    closeFrame(untouched.id);
    onMadeRoom(untouched.document.source.name);
  }, []);

  return {
    ...state, openRaws, add, openNext, cancel,
    canMakeRoom: tabs.some((tab) => isRawTab(tab) && !tab.document.dirty && tab.document.status !== 'loading'),
  };
}
