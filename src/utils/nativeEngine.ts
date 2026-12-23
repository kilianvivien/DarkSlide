import type { DustDetectRequest, DustMark } from '../types';
import { MAX_HIGH_DEPTH_RAW_PIXELS } from '../constants';
import type { ProgressReport } from './activityStore';
import { appendDiagnostic } from './diagnostics';
import { judgeDust } from './dustEvidence';
import { getVisibleMarks } from './dustGeometry';
import type { FilmBaseMeasure } from './filmBaseFinder';
import type { FlatFieldProfile } from './flatField';
import { nameFindings, type NativeDustFindings, type NativeDustPlan, packDustRequest, packFilmBaseRequest, packOverviewRequest } from './nativeAnalysis';
import { getReducedPreviewSizes } from './previewLevels';
import { decodeRawHeader, mirrorFromExifOrientation, normalizeRawIpcBuffer } from './rawImport';
import { getOverviewBytes, type RawOverview } from './rawOverview';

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

/** What the import needs of a RAW decoded just before, `payload` being that decode. */
export async function readOverviewNatively(path: string, payload: ArrayBuffer, flatField: FlatFieldProfile | null, analysisOnly = false): Promise<RawOverview | undefined> {
  try {
    const raw = decodeRawHeader(payload);
    // Larger scans keep no 16-bit data in the worker, which then uses its canvas.
    if (raw.width * raw.height > MAX_HIGH_DEPTH_RAW_PIXELS) return undefined;
    const levels = getReducedPreviewSizes(raw.width, raw.height).filter(level => !analysisOnly || level.maxDimension <= 1024);
    const { invoke } = await import('@tauri-apps/api/core');
    const request = packOverviewRequest(path, raw.width, raw.height, flatField, mirrorFromExifOrientation(raw.orientation), levels);
    const buffer = normalizeRawIpcBuffer(await invoke<unknown>('read_overview', request));
    if (buffer.byteLength !== getOverviewBytes(raw.width, raw.height, levels)) throw new Error('The overview has the wrong size.');
    return { buffer, width: raw.width, height: raw.height, levels };
  } catch (error) {
    noteFallback('overview', error);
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

export async function answerNativeRead({ nativeRead, port }: { nativeRead: Uint8Array | string | import('./nativeRegion').BandRequest; port: MessagePort }) {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const data = typeof nativeRead === 'string'
      ? await invoke('decode_raw_binary', { path: nativeRead, full: true })
      : nativeRead instanceof Uint8Array ? await invoke('read_region', nativeRead)
        : 'preview' in nativeRead ? await invoke('convert_preview', nativeRead.preview)
        : 'prepare' in nativeRead ? await invoke('prepare_bands', nativeRead.prepare).then(() => new ArrayBuffer(0))
          : await invoke('read_band', nativeRead);
    const buffer = normalizeRawIpcBuffer(data);
    try {
      port.postMessage(buffer, [buffer]);
    } catch (error) {
      // WebKit can expose a non-detachable IPC buffer.
      if (!(error instanceof DOMException) || error.name !== 'DataCloneError') throw error;
      port.postMessage(buffer);
    }
  } catch (error) {
    noteFallback('read-region', error);
    port.postMessage(String(error));
  } finally {
    port.close();
  }
}
