import { type RefObject, useCallback, useMemo, useRef, useState } from 'react';
import type { CropTab, WorkspaceDocument } from '../types';
import { type AppliedLevel, type Framing, getLevelStart, type LevelProposal, proposeLevel } from '../utils/autoLevel';
import { withShownFormat } from '../utils/cropFormats';
import { getTransformedDimensions } from '../utils/cropGeometry';
import type { ImageWorkerClient } from '../utils/imageWorkerClient';

interface Pending { documentId: string; current: Framing; before: Framing; level: LevelProposal }

const isSameFraming = (a: Framing, b: Framing) => a.crop === b.crop && a.rotation === b.rotation && a.levelAngle === b.levelAngle;

/** Finds how far the picture leans and holds the proposal until it is applied, dismissed or overtaken by an edit. */
export function useAutoLevel({ documentState, cropTab, isVisible, workerClientRef }: {
  documentState: WorkspaceDocument | null;
  cropTab: CropTab;
  isVisible: boolean;
  workerClientRef: RefObject<ImageWorkerClient | null>;
}) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [isFinding, setIsFinding] = useState(false);
  const appliedRef = useRef(new Map<string, AppliedLevel>());
  const documentRef = useRef(documentState);
  documentRef.current = documentState;

  const isCurrent = isVisible && pending !== null && documentState !== null
    && pending.documentId === documentState.id && isSameFraming(pending.current, documentState.settings);
  const proposal = useMemo(() => (isCurrent ? pending.level : null), [isCurrent, pending]);

  const find = useCallback(async (): Promise<'proposed' | 'level' | 'unclear' | 'overtaken'> => {
    const worker = workerClientRef.current;
    if (!worker || !documentState) return 'overtaken';
    const { id, source, settings, cropSource } = documentState;
    const current: Framing = { crop: settings.crop, rotation: settings.rotation, levelAngle: settings.levelAngle };
    const size = getTransformedDimensions(source.width, source.height, current.rotation + current.levelAngle);
    const before = getLevelStart(
      { ...current, crop: withShownFormat(current.crop, cropSource, size.width, size.height, cropTab) },
      appliedRef.current.get(id),
    );
    setPending(null);
    setIsFinding(true);
    try {
      const found = await worker.detectHorizon(id, before);
      const latest = documentRef.current;
      if (latest?.id !== id || !isSameFraming(latest.settings, current)) return 'overtaken';
      if (!found) return 'unclear';
      const level = proposeLevel(before, found, source.width, source.height, current.levelAngle);
      if (!level) return 'level';
      setPending({ documentId: id, current, before, level });
      return 'proposed';
    } finally {
      setIsFinding(false);
    }
  }, [cropTab, documentState, workerClientRef]);

  /** Call when the proposal is applied. */
  const remember = useCallback(() => {
    if (!pending) return;
    appliedRef.current.set(pending.documentId, { before: pending.before, rotation: pending.current.rotation, crop: pending.level.crop });
    setPending(null);
  }, [pending]);

  const dismiss = useCallback(() => setPending(null), []);

  return { proposal, isFinding, find, remember, dismiss };
}
