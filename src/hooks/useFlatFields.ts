import { useCallback, type RefObject } from 'react';
import type { DecodedImage, DocumentTab, FilmProfile, FlatFieldChoice, WorkspaceDocument } from '../types';
import { withActivity } from '../utils/activityStore';
import { decideByAnswer, isSameCapture, rememberFlatFieldAnswer } from '../utils/flatFieldAnswers';
import { noticeFlatField } from '../utils/flatFieldNotices';
import { findFlatField, isSameFlatField, type ScanCapture } from '../utils/flatFieldStore';
import type { ImageWorkerClient } from '../utils/imageWorkerClient';
import type { FlatFieldMatch } from '../utils/matchFlatField';
import { refitTone, resolveDocumentProfile } from '../utils/presetRecipe';
import { pushToast } from '../utils/toastStore';

type Options = {
  tabsRef: RefObject<DocumentTab[]>;
  workerClientRef: RefObject<ImageWorkerClient | null>;
  profilesById: ReadonlyMap<string, FilmProfile>;
  fallbackProfile: FilmProfile;
  updateTabById: (tabId: string, updater: (tab: DocumentTab) => DocumentTab) => void;
  /** Matches frames with their roll again after they were measured anew. */
  rematchFrames: (ids: string[]) => Promise<void>;
  pictureFrame: (document: WorkspaceDocument) => Promise<void>;
  invalidatePreview: () => void;
  formatError: (error: unknown) => string;
};

export function getScanCapture({ source }: Pick<WorkspaceDocument, 'source'>): ScanCapture | null {
  return source.capture ? { width: source.width, height: source.height, setup: source.capture } : null;
}

/** A frame after its pixels were corrected differently and measured again. The user's own settings stay. */
export function withNewCorrection(tab: DocumentTab, decoded: DecodedImage, flatField: FlatFieldChoice | null, isNegative: boolean): DocumentTab {
  const { document } = tab;
  const tone = decoded.startupTone ?? null;
  const refit = (settings: WorkspaceDocument['settings']) => (isNegative ? refitTone(settings, tone) : settings);
  return {
    ...tab,
    // Undo must not bring back the exposure of the other measurement.
    historyStack: tab.historyStack.map((entry) => ({ ...entry, settings: refit(entry.settings) })),
    document: {
      ...document,
      flatField,
      previewLevels: decoded.previewLevels,
      estimatedFilmBase: decoded.estimatedFilmBase ?? null,
      estimatedFilmBaseSample: decoded.estimatedFilmBase?.sample ?? decoded.estimatedFilmBaseSample ?? null,
      estimatedDensityBalance: decoded.estimatedDensityBalance ?? null,
      estimatedFlare: decoded.estimatedFlare,
      startupTone: tone,
      toneRange: decoded.toneRange ?? null,
      rollMatch: null,
      conversionUpdate: null,
      settings: refit(document.settings),
      rawImportProfile: document.rawImportProfile && {
        ...document.rawImportProfile,
        defaultSettings: refit(document.rawImportProfile.defaultSettings),
      },
    },
  };
}

/** Changes the flat field of open frames, and asks when DarkSlide cannot decide. */
export function useFlatFields({
  tabsRef, workerClientRef, profilesById, fallbackProfile, updateTabById, rematchFrames, pictureFrame, invalidatePreview, formatError,
}: Options) {
  const find = useCallback((id: string) => tabsRef.current.find((tab) => tab.id === id)?.document, [tabsRef]);

  const correct = useCallback(async (ids: string[], choice: FlatFieldChoice | null) => {
    const worker = workerClientRef.current;
    const reference = findFlatField(choice);
    if (!worker || (choice && !reference)) return;
    const changed: string[] = [];
    const matched: string[] = [];
    try {
      await withActivity('load', 'Changing the flat field', `Correcting frame 1 of ${ids.length}`, async (report) => {
        for (const [index, id] of ids.entries()) {
          report(`Correcting frame ${index + 1} of ${ids.length}`, index / ids.length);
          const before = find(id);
          if (!before || isSameFlatField(before.flatField, choice)) continue;
          const decoded = await worker.changeFlatField(id, reference?.profile ?? null);
          const latest = find(id);
          if (!latest) continue;
          if (latest.rollMatch) matched.push(id);
          const isNegative = (resolveDocumentProfile(latest, profilesById, fallbackProfile).filmType ?? 'negative') === 'negative';
          updateTabById(id, (tab) => withNewCorrection(tab, decoded, choice, isNegative));
          changed.push(id);
        }
      });
    } catch (error) {
      pushToast({ level: 'error', title: 'Couldn’t change the flat field', message: formatError(error) });
    }
    if (changed.length === 0) return;
    invalidatePreview();
    // Let the frames take their new measurements first.
    await new Promise((resolve) => { window.setTimeout(resolve, 0); });
    if (matched.length > 0) await rematchFrames(matched);
    for (const id of changed.filter((item) => !matched.includes(item))) {
      const document = find(id);
      if (document) await pictureFrame(document);
    }
  }, [fallbackProfile, find, formatError, invalidatePreview, pictureFrame, profilesById, rematchFrames, updateTabById, workerClientRef]);

  /** Open frames of one setup that have another correction and no edits to protect. */
  const findOthers = useCallback((scan: ScanCapture, choice: FlatFieldChoice | null) => (
    tabsRef.current.filter(({ document }) => {
      const other = getScanCapture(document);
      return other && isSameCapture(other, scan) && !document.dirty && document.status !== 'loading' && !isSameFlatField(document.flatField, choice);
    }).map((tab) => tab.id)
  ), [tabsRef]);

  const answer = useCallback((scan: ScanCapture, choice: FlatFieldChoice | null) => {
    rememberFlatFieldAnswer(scan, choice);
    return correct(findOthers(scan, choice), choice);
  }, [correct, findOthers]);

  /** After a scan opened: says what happened, and asks if there is something to decide. */
  const announceFlatField = useCallback((document: WorkspaceDocument, match: FlatFieldMatch | null) => {
    const scan = getScanCapture(document);
    if (!scan || !match) return;
    const earlier = decideByAnswer(scan);
    // Answered while this scan was still opening.
    if (earlier !== undefined) void answer(scan, earlier);
    else noticeFlatField(document.source.name, scan, match, (choice) => void answer(scan, choice));
  }, [answer]);

  /** Chosen by the user for one frame, so it is part of the frame's edit. */
  const chooseFlatField = useCallback(async (id: string, choice: FlatFieldChoice | null) => {
    await correct([id], choice);
    const document = find(id);
    const scan = document && getScanCapture(document);
    if (!scan || !isSameFlatField(document.flatField, choice)) return;
    updateTabById(id, (tab) => ({ ...tab, document: { ...tab.document, dirty: true } }));
    const others = findOthers(scan, choice).filter((other) => other !== id).length;
    if (others > 0) {
      pushToast({
        level: 'info',
        title: 'Flat field changed',
        message: `${others} other open ${others === 1 ? 'frame was' : 'frames were'} taken with the same setup and ${others === 1 ? 'has' : 'have'} no edits.`,
        action: { label: `Change ${others === 1 ? 'It' : 'Them'} Too`, run: () => void answer(scan, choice) },
      });
    }
  }, [answer, correct, find, findOthers, updateTabById]);

  return { announceFlatField, chooseFlatField };
}
