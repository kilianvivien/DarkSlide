import type { DecodeRequest, FlatFieldChoice } from '../types';
import type { ImageWorkerClient } from './imageWorkerClient';
import type { ProgressReport } from './activityStore';
import { decodeDesktopRawForWorker } from './desktopRaw';
import { isDesktopShell } from './fileBridge';
import { decideFlatField } from './flatFieldStore';
import { getCaptureSetup } from './matchFlatField';
import { decodeRawHeader } from './rawImport';
import { readRawFile } from './rawReader';

export interface RawSource {
  documentId: string;
  fileName: string;
  size: number;
  /** Where the desktop app finds the file. */
  path?: string | null;
  /** What the browser reads. */
  file?: File | null;
  /** Files exported without opening a tab only use the analysis levels. */
  analysisOnly?: boolean;
  /** From an earlier edit. Missing when the matching reference is wanted. */
  flatField?: FlatFieldChoice | null;
}

/**
 * Reads a RAW, in the desktop engine or in the browser. Pass `readAgain` on to
 * the worker client, so that the frame can sleep.
 */
export async function decodeRaw({ path, file, ...source }: RawSource) {
  if (isDesktopShell()) {
    if (!path) throw new Error(`"${source.fileName}" has no file path. Open it with File > Open.`);
    return { ...await decodeDesktopRawForWorker({ ...source, path }), readAgain: undefined };
  }
  if (!file) throw new Error(`"${source.fileName}" is no longer available. Add the file again.`);
  const startedAt = performance.now();
  const { buffer, digest } = await readRawFile(file);
  const rawResult = decodeRawHeader(buffer);
  const capture = { width: rawResult.width, height: rawResult.height, setup: getCaptureSetup(rawResult) };
  const flatField = decideFlatField(capture, source.flatField);
  return {
    rawResult, capture, flatField,
    decodeRequest: {
      documentId: source.documentId, fileName: source.fileName, size: source.size,
      buffer, mime: 'image/x-raw-ipc', rawNativeMs: performance.now() - startedAt,
      rawFlatField: flatField.reference?.profile ?? null, cameraColorMatrix: rawResult.cameraColorMatrix,
    } satisfies DecodeRequest as DecodeRequest,
    readAgain: async () => (await readRawFile(file, digest)).buffer,
  };
}

/** Reads a RAW into the worker, once there is room for its full pixels. */
export async function openRaw(
  worker: ImageWorkerClient,
  source: RawSource,
  { displayScaleFactor, onProgress }: { displayScaleFactor?: number; onProgress?: ProgressReport } = {},
) {
  const release = await worker.reserveRaw(source.documentId);
  try {
    const { rawResult, capture, flatField, decodeRequest, readAgain } = await decodeRaw(source);
    const request = displayScaleFactor === undefined ? decodeRequest : { ...decodeRequest, displayScaleFactor };
    return { rawResult, capture, flatField, decoded: await worker.decode(request, onProgress, readAgain) };
  } finally {
    release();
  }
}
