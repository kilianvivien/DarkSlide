import type { DecodeRequest, FlatFieldChoice } from '../types';
import { decodeRawHeader, normalizeRawIpcBuffer } from './rawImport';
import { decideFlatField } from './flatFieldStore';
import { getCaptureSetup } from './matchFlatField';
import { measureFilmBaseNatively, readOverviewNatively } from './nativeEngine';

export interface DesktopRawDecodeForWorkerOptions {
  documentId: string;
  fileName: string;
  path: string;
  size: number;
  /** Files exported without opening a tab only use the analysis levels. */
  analysisOnly?: boolean;
  /** From an earlier edit. Missing when the matching reference is wanted. */
  flatField?: FlatFieldChoice | null;
}

export async function decodeDesktopRawForWorker(options: DesktopRawDecodeForWorkerOptions) {
  const { invoke } = await import('@tauri-apps/api/core');
  const startedAt = performance.now();
  const buffer = normalizeRawIpcBuffer(await invoke<unknown>('decode_raw_binary', { path: options.path }));
  const rawNativeMs = performance.now() - startedAt;
  // Ordinary imports leave the full scan in the desktop engine.
  const rawResult = decodeRawHeader(buffer);
  const capture = { width: rawResult.width, height: rawResult.height, setup: getCaptureSetup(rawResult) };
  const flatField = decideFlatField(capture, options.flatField);
  const rawFlatField = flatField.reference?.profile ?? null;
  const rawFilmBase = await measureFilmBaseNatively(options.path, rawResult.width, rawResult.height, rawFlatField);
  const rawOverview = await readOverviewNatively(options.path, buffer, rawFlatField, options.analysisOnly ? 1024 : Infinity);

  return {
    rawResult, capture, flatField,
    decodeRequest: {
      documentId: options.documentId, fileName: options.fileName, size: options.size,
      buffer, mime: 'image/x-raw-ipc', nativeRawPath: options.path, rawNativeMs,
      rawFlatField, rawFilmBase, rawOverview,
      cameraColorMatrix: rawResult.cameraColorMatrix,
    } satisfies DecodeRequest,
  };
}
