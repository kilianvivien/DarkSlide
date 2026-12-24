import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { DocumentTab, WorkspaceDocument } from '../types';
import type { ImageWorkerClient } from '../utils/imageWorkerClient';
import type { FilmstripThumbnail } from '../utils/filmstripThumbnails';
import { applySelectionClick, FilmstripSelection, reconcileSelection } from '../utils/filmstripSelection';
import { loadFilmstripCollapsed, saveFilmstripCollapsed } from '../utils/filmstripVisibility';

interface FilmstripOptions {
  tabs: DocumentTab[];
  activeTabId: string | null;
  setActiveTabId: (id: string) => void;
  status: WorkspaceDocument['status'] | undefined;
  workerClientRef: RefObject<ImageWorkerClient | null>;
}

export function useFilmstrip({ tabs, activeTabId, setActiveTabId, status, workerClientRef }: FilmstripOptions) {
  const [filmstripThumbnails, setFilmstripThumbnails] = useState<Record<string, FilmstripThumbnail>>({});
  // The last picture of each frame, for frames that must load their file again.
  const framePicturesRef = useRef(new Map<string, { picture: Blob; angle: number }>());
  // ── Filmstrip selection ───────────────────────────────────────────────
  const [filmstripSelection, setFilmstripSelection] = useState<FilmstripSelection>({ ids: [], anchorId: null });
  const [isRunningSelectionAction, setIsRunningSelectionAction] = useState(false);
  const tabIdsInOrder = useMemo(() => tabs.map((tab) => tab.id), [tabs]);

  useEffect(() => {
    setFilmstripSelection((current) => reconcileSelection(current, tabIdsInOrder, activeTabId));
  }, [activeTabId, tabIdsInOrder]);

  useEffect(() => {
    if (!activeTabId || status !== 'ready' || isRunningSelectionAction) return;
    const index = tabIdsInOrder.indexOf(activeTabId);
    const next = index >= 0 && tabIdsInOrder[index + 1];
    if (!next) return;
    const timer = window.setTimeout(() => workerClientRef.current?.warmNeighbour(next), 350);
    return () => window.clearTimeout(timer);
  }, [activeTabId, status, isRunningSelectionAction, tabIdsInOrder, workerClientRef]);

  // Drop thumbnails of closed frames.
  useEffect(() => {
    for (const id of framePicturesRef.current.keys()) {
      if (!tabIdsInOrder.includes(id)) framePicturesRef.current.delete(id);
    }
    setFilmstripThumbnails((current) => {
      const stale = Object.keys(current).filter((id) => !tabIdsInOrder.includes(id));
      if (stale.length === 0) return current;
      const next = { ...current };
      for (const id of stale) delete next[id];
      return next;
    });
  }, [tabIdsInOrder]);

  const handleFilmstripFrameClick = useCallback((tabId: string, modifiers: { toggle: boolean; range: boolean }) => {
    setFilmstripSelection((current) => applySelectionClick(
      { ids: current.ids, anchorId: current.anchorId ?? activeTabId },
      tabIdsInOrder,
      tabId,
      modifiers,
    ));
    // Only a plain click opens the clicked frame. Cmd/Ctrl- and Shift-clicks
    // change the selection and keep the current frame open, so it stays the
    // source for "Sync look".
    if (!modifiers.toggle && !modifiers.range) {
      setActiveTabId(tabId);
    }
  }, [activeTabId, setActiveTabId, tabIdsInOrder]);

  const handleClearFilmstripSelection = useCallback(() => {
    setFilmstripSelection({ ids: activeTabId ? [activeTabId] : [], anchorId: activeTabId });
  }, [activeTabId]);

  const [filmstripCollapsed, setFilmstripCollapsed] = useState(loadFilmstripCollapsed);
  const handleToggleFilmstrip = useCallback(() => {
    setFilmstripCollapsed((current) => {
      saveFilmstripCollapsed(!current);
      return !current;
    });
  }, []);

  return {
    filmstripSelection, handleFilmstripFrameClick, handleClearFilmstripSelection,
    filmstripCollapsed, handleToggleFilmstrip, filmstripThumbnails, setFilmstripThumbnails,
    framePicturesRef, isRunningSelectionAction, setIsRunningSelectionAction,
  };
}
