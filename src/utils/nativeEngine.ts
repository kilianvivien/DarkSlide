import type { DustDetectRequest, DustMark } from '../types';
import { MAX_HIGH_DEPTH_RAW_PIXELS } from '../constants';
import type { ProgressReport } from './activityStore';
import { appendDiagnostic } from './diagnostics';
import { judgeDust } from './dustEvidence';
import { getVisibleMarks } from './dustGeometry';
import type { FilmBaseMeasure } from './filmBaseFinder';
import type { FlatFieldProfile } from './flatField';
import { nameFindings, type NativeDustFindings, type NativeDustPlan, packDustRequest, packFilmBaseRequest, packPreviewRequest } from './nativeAnalysis';
import { getReducedPreviewSizes, type NativePreviews } from './previewLevels';
import { decodeRawIpcPayload, mirrorFromExifOrientation, normalizeRawIpcBuffer } from './rawImport';

// Sends requests to the desktop engine. The analysis functions return
// `undefined` when it cannot do them; the worker then measures the same numbers.

function noteFallback(step: string, error: unknown) {
  appendDiagnostic({
    level: 'info',
    code: 'NATIVE_ANALYSIS_FALLBACK',
    message: step,
    context: { step, reason: error instanceof Error ? error.message : String(error) },
  });
}

/** Runs a command of the desktop engine and passes its progress on. */
export async function invokeWithProgress<T>(command: string, id: string, body: Uint8Array, report: ProgressReport): Promise<T> {
  const [{ invoke }, { listen }] = await Promise.all([import('@tauri-apps/api/core'), import('@tauri-apps/api/event')]);
  const stopListening = await listen<{ id: string; step: string; fraction: number }>('engine-progress', ({ payload }) => {
    if (payload.id === id) report(payload.step, payload.fraction * 0.98);
  });
  try {
    return await invoke<T>(command, body);
  } finally {
    stopListening();
  }
}

/** The film base of a RAW decoded just before. Null when the scan shows none. */
export async function measureFilmBaseNatively(path: string, width: number, height: number, flatField: FlatFieldProfile | null): Promise<FilmBaseMeasure | null | undefined> {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const measure = await invoke<FilmBaseMeasure | null | undefined>('measure_film_base', packFilmBaseRequest(path, width, height, flatField));
    if (measure !== null && !measure?.kind) throw new Error('The engine gave no answer.');
    return measure;
  } catch (error) {
    noteFallback('film-base', error);
    return undefined;
  }
}

/** The preview levels of a RAW decoded just before, `payload` being that decode. */
export async function makePreviewsNatively(path: string, payload: ArrayBuffer, flatField: FlatFieldProfile | null): Promise<NativePreviews | undefined> {
  try {
    const raw = decodeRawIpcPayload(payload);
    // Larger scans keep no 16-bit data in the worker, which then uses its canvas.
    if (raw.width * raw.height > MAX_HIGH_DEPTH_RAW_PIXELS) return undefined;
    const levels = getReducedPreviewSizes(raw.width, raw.height);
    if (levels.length === 0) return undefined;
    const { invoke } = await import('@tauri-apps/api/core');
    const request = packPreviewRequest(path, raw.width, raw.height, flatField, mirrorFromExifOrientation(raw.orientation), levels);
    const buffer = normalizeRawIpcBuffer(await invoke<unknown>('make_previews', request));
    if (buffer.byteLength !== levels.reduce((sum, level) => sum + level.width * level.height * 4, 0)) throw new Error('The previews have the wrong size.');
    return { buffer, levels };
  } catch (error) {
    noteFallback('previews', error);
    return undefined;
  }
}

export async function findDustNatively(plan: NativeDustPlan, settings: DustDetectRequest['settings'], report: ProgressReport): Promise<DustMark[] | undefined> {
  try {
    const id = crypto.randomUUID();
    const findings = nameFindings(await invokeWithProgress<NativeDustFindings>('search_dust', id, packDustRequest(id, plan), report));
    return getVisibleMarks(judgeDust(plan.scan, plan.options, findings, plan.scannerDust), settings, plan.scan.width, plan.scan.height);
  } catch (error) {
    noteFallback('dust', error);
    return undefined;
  }
}
