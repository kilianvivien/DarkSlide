import type { CaptureSetup } from '../types';
import type { FlatFieldBuildResult } from './flatField';
import { normalizeRawIpcBuffer } from './rawImport';
import { readRawFile } from './rawReader';

export type FlatFieldMeasurement = FlatFieldBuildResult & { setup: CaptureSetup };

/**
 * Reads a frame of the bare light source exactly like a scan (camera-native,
 * no gains) and turns it into a flat-field map: by its path on the desktop,
 * from the chosen file in the browser.
 */
export async function measureFlatField(source: { path: string } | { file: File }, name: string): Promise<FlatFieldMeasurement> {
  const buffer = 'path' in source
    ? normalizeRawIpcBuffer(await (await import('@tauri-apps/api/core')).invoke<unknown>('decode_raw_binary', { path: source.path, full: true }))
    : (await readRawFile(source.file)).buffer;
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./calibrationWorker.ts', import.meta.url), { type: 'module' });
    const timer = setTimeout(() => { worker.terminate(); reject(new Error('Flat-field calibration timed out.')); }, 30_000);
    const finish = () => { clearTimeout(timer); worker.terminate(); };
    worker.onmessage = (event: MessageEvent<{ result?: FlatFieldMeasurement; error?: string }>) => {
      finish();
      if (event.data.result) resolve(event.data.result);
      else reject(new Error(event.data.error ?? 'Flat-field calibration failed.'));
    };
    worker.onerror = (event) => { finish(); reject(new Error(event.message || 'Flat-field calibration failed.')); };
    try {
      worker.postMessage({ buffer, name }, [buffer]);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'DataCloneError') {
        try { worker.postMessage({ buffer, name }); } catch (cloneError) { finish(); reject(cloneError); }
      } else { finish(); reject(error); }
    }
  });
}
