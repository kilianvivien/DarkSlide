import { useCallback, useRef } from 'react';
import type { DocumentTab, FilmProfile, Roll, WorkspaceDocument } from '../types';
import { withActivity } from '../utils/activityStore';
import { getResolvedInputProfileId } from '../utils/appHelpers';
import type { ImageWorkerClient } from '../utils/imageWorkerClient';
import { refitTone, resolveDocumentProfile } from '../utils/presetRecipe';
import { getFrameKey } from '../utils/rolls';
import { calibrateRoll, isNoticeable, type RollFrame, type RollFrameResult } from '../utils/rollCalibration';
import { pushToast } from '../utils/toastStore';

type Options = {
  tabsRef: React.RefObject<DocumentTab[]>;
  workerClientRef: React.RefObject<ImageWorkerClient | null>;
  profilesById: ReadonlyMap<string, FilmProfile>;
  fallbackProfile: FilmProfile;
  updateTabById: (tabId: string, updater: (tab: DocumentTab) => DocumentTab) => void;
  getRollById: (rollId: string | null) => Roll | null;
  updateRoll: (rollId: string, updates: Partial<Roll>) => void;
  /** Makes the filmstrip picture of a frame again. */
  pictureFrame: (document: WorkspaceDocument) => Promise<void>;
  /** The preview on screen no longer matches the frame's measurements. */
  invalidatePreview: () => void;
};

const plural = (count: number) => `${count} frame${count === 1 ? '' : 's'}`;

function currentResult(document: WorkspaceDocument): RollFrameResult | null {
  if (!document.estimatedFilmBase) return null;
  return {
    analysis: {
      filmBase: document.estimatedFilmBase,
      densityBalance: document.estimatedDensityBalance ?? null,
      flare: document.estimatedFlare ?? [0, 0, 0],
    },
    startupTone: document.startupTone ?? null,
    toneRange: document.toneRange ?? null,
  };
}

/** Puts measurements on a frame. Changes the user made to exposure stay on top. */
export function applyRollResult(tab: DocumentTab, result: RollFrameResult, rollMatch: WorkspaceDocument['rollMatch']): DocumentTab {
  const { analysis, startupTone, toneRange } = result;
  const { document } = tab;
  return {
    ...tab,
    // Undo must not bring back the exposure of the other measurement.
    historyStack: tab.historyStack.map((entry) => ({ ...entry, settings: refitTone(entry.settings, startupTone) })),
    document: {
      ...document,
      estimatedFilmBase: analysis.filmBase,
      estimatedFilmBaseSample: analysis.filmBase.sample,
      estimatedDensityBalance: analysis.densityBalance,
      estimatedFlare: analysis.flare,
      startupTone,
      toneRange,
      rollMatch,
      settings: refitTone(document.settings, startupTone),
      rawImportProfile: document.rawImportProfile && {
        ...document.rawImportProfile,
        defaultSettings: refitTone(document.rawImportProfile.defaultSettings, startupTone),
      },
    },
  };
}

/** Gives the open frames of a roll the same film base colour and channel balance. */
export function useRollMatching({
  tabsRef, workerClientRef, profilesById, fallbackProfile, updateTabById, getRollById, updateRoll, pictureFrame, invalidatePreview,
}: Options) {
  // What each filmstrip picture was made with, to redo only those that change.
  const picturedWith = useRef(new Map<string, RollFrameResult>());

  const toFrame = useCallback((document: WorkspaceDocument, mayChange: boolean): RollFrame | null => {
    const profile = resolveDocumentProfile(document, profilesById, fallbackProfile);
    const own = document.rollMatch ?? currentResult(document);
    if (!own || (profile.filmType ?? 'negative') !== 'negative') return null;
    return {
      ...own,
      id: document.id,
      kind: document.source.extension.toLowerCase(),
      inputProfileId: getResolvedInputProfileId(document.source, document.colorManagement),
      locked: !mayChange || !document.toneRange || Boolean(own.analysis.legacy)
        || Boolean(document.conversionUpdate) || Boolean(document.settings.filmBaseSample),
    };
  }, [fallbackProfile, profilesById]);

  const applyToFrame = useCallback(async (document: WorkspaceDocument, result: RollFrameResult, rollMatch: WorkspaceDocument['rollMatch']) => {
    await workerClientRef.current?.applyFilmBaseEstimate({
      documentId: document.id,
      estimatedFilmBase: result.analysis.filmBase,
      estimatedDensityBalance: result.analysis.densityBalance,
    });
    updateTabById(document.id, (tab) => applyRollResult(tab, result, rollMatch));
  }, [updateTabById, workerClientRef]);

  const refreshPictures = useCallback(async (changed: Map<string, RollFrameResult>) => {
    invalidatePreview();
    const ids = Array.from(changed).filter(([id, result]) => {
      const before = picturedWith.current.get(id);
      return !before || isNoticeable(before, result);
    }).map(([id]) => id);
    if (ids.length === 0) return;
    // Let the frames take their new measurements first.
    await new Promise((resolve) => { window.setTimeout(resolve, 0); });
    await withActivity('load', 'Matching the roll', `Updating picture 1 of ${ids.length}`, async (report) => {
      for (const [index, id] of ids.entries()) {
        report(`Updating picture ${index + 1} of ${ids.length}`, index / ids.length);
        const document = tabsRef.current.find((tab) => tab.id === id)?.document;
        if (document) await pictureFrame(document);
        const shown = document && currentResult(document);
        if (shown) picturedWith.current.set(id, shown);
      }
    });
  }, [invalidatePreview, pictureFrame, tabsRef]);

  const undoMatch = useCallback(async (ids: string[], rollId: string | null) => {
    const changed = new Map<string, RollFrameResult>();
    for (const { document } of tabsRef.current) {
      if (!ids.includes(document.id) || !document.rollMatch) continue;
      await applyToFrame(document, document.rollMatch, null);
      changed.set(document.id, document.rollMatch);
    }
    // Frames opened later must not bring the matching back.
    if (rollId) updateRoll(rollId, { keepFramesSeparate: true, referenceFrame: null });
    if (changed.size > 0) await refreshPictures(changed);
  }, [applyToFrame, refreshPictures, tabsRef, updateRoll]);

  const matchFrames = useCallback(async (documents: WorkspaceDocument[], canChange: (document: WorkspaceDocument) => boolean, rollId: string | null) => {
    const frames = documents.flatMap((document) => toFrame(document, canChange(document)) ?? []);
    const wanted = getRollById(rollId)?.referenceFrame;
    const reference = wanted ? documents.find((document) => getFrameKey(document) === wanted) : undefined;
    const { results, measuredFrom, reference: followed } = calibrateRoll(frames, reference?.id ?? null);
    if (results.size === 0) return false;
    for (const document of documents) {
      const result = results.get(document.id);
      const own = document.rollMatch ?? currentResult(document);
      if (result && own) await applyToFrame(document, result, own);
    }
    const name = getRollById(rollId)?.name;
    pushToast({
      level: 'success',
      title: name ? `Matched ${plural(results.size)} of ${name}` : `Matched ${plural(results.size)}`,
      message: followed ? `Colors follow ${reference?.source.name}. Exposure stays separate for each frame.` : `Film color measured on ${measuredFrom.length} of ${plural(documents.length)}. Exposure stays separate for each one.`,
      action: { label: 'Undo', run: () => void undoMatch(Array.from(results.keys()), rollId) },
    });
    await refreshPictures(results);
    return true;
  }, [applyToFrame, getRollById, refreshPictures, toFrame, undoMatch]);

  /** After several scans were opened: matches them with the rest of their roll. */
  const matchOpenedFrames = useCallback(async (openedIds: string[]) => {
    // The last frame reaches the tabs with the next render.
    await new Promise((resolve) => { window.setTimeout(resolve, 0); });
    const opened = tabsRef.current.filter((tab) => openedIds.includes(tab.id));
    for (const rollId of new Set(opened.map((tab) => tab.rollId))) {
      if (getRollById(rollId)?.keepFramesSeparate) continue;
      // Without a folder, only the scans picked together belong together.
      const group = rollId ? tabsRef.current.filter((tab) => tab.rollId === rollId) : opened.filter((tab) => !tab.rollId);
      await matchFrames(
        group.map((tab) => tab.document),
        (document) => !document.dirty && (openedIds.includes(document.id) || Boolean(document.rollMatch)),
        rollId,
      );
    }
  }, [getRollById, matchFrames, tabsRef]);

  /** For frames that were matched and then measured again. Edited ones too. */
  const rematchFrames = useCallback(async (ids: string[]) => {
    const again = tabsRef.current.filter((tab) => ids.includes(tab.id));
    for (const rollId of new Set(again.map((tab) => tab.rollId))) {
      const group = rollId ? tabsRef.current.filter((tab) => tab.rollId === rollId) : again.filter((tab) => !tab.rollId);
      await matchFrames(group.map((tab) => tab.document), (document) => ids.includes(document.id), rollId);
    }
  }, [matchFrames, tabsRef]);

  /** Asked for by the user, so edited frames take part too. */
  const matchRoll = useCallback(async (rollId: string) => {
    updateRoll(rollId, { keepFramesSeparate: false });
    const group = tabsRef.current.filter((tab) => tab.rollId === rollId).map((tab) => tab.document);
    return matchFrames(group, () => true, rollId);
  }, [matchFrames, tabsRef, updateRoll]);

  /** Makes the roll follow the colours of one frame, or none (automatic). */
  const setRollReference = useCallback((rollId: string, tabId: string | null) => {
    const document = tabsRef.current.find((tab) => tab.id === tabId)?.document;
    updateRoll(rollId, { referenceFrame: document ? getFrameKey(document) : null });
    return matchRoll(rollId);
  }, [matchRoll, tabsRef, updateRoll]);

  const undoRollMatch = useCallback((rollId: string) => (
    undoMatch(tabsRef.current.filter((tab) => tab.rollId === rollId).map((tab) => tab.id), rollId)
  ), [tabsRef, undoMatch]);

  /**
   * Makes the filmstrip picture of a scan that just opened. It already uses
   * what the frames before it showed about the roll, so that most pictures are
   * right the first time. A saved edit keeps its look.
   */
  const pictureOpenedFrame = useCallback(async (document: WorkspaceDocument, isSavedEdit = false) => {
    let shown = document;
    const separate = !document.rollId || getRollById(document.rollId)?.keepFramesSeparate;
    if (!separate && !isSavedEdit && !document.dirty && !document.rollMatch) {
      const wanted = getRollById(document.rollId ?? null)?.referenceFrame;
      const others = tabsRef.current.filter((tab) => tab.rollId === document.rollId && tab.id !== document.id).map((tab) => tab.document);
      const reference = [...others, document].find((other) => getFrameKey(other) === wanted);
      const frames = [...others.map((other) => toFrame(other, false)), toFrame(document, true)].flatMap((frame) => frame ?? []);
      const result = calibrateRoll(frames, reference?.id ?? null).results.get(document.id);
      const own = currentResult(document);
      if (result && own) {
        await applyToFrame(document, result, own);
        shown = applyRollResult({ document, historyStack: [] } as unknown as DocumentTab, result, own).document;
      }
    }
    await pictureFrame(shown);
    const used = currentResult(shown);
    if (used) picturedWith.current.set(document.id, used);
  }, [applyToFrame, getRollById, pictureFrame, tabsRef, toFrame]);

  return { matchOpenedFrames, rematchFrames, matchRoll, setRollReference, undoRollMatch, pictureOpenedFrame };
}
