import type { PixelRect } from './highDepthGeometry';
import { getFlatFieldTables, type FlatFieldProfile } from './flatField';
import { flatFieldParts, packNativeRequest } from './nativeExport';

export interface RegionSource {
  path: string;
  mirror: boolean;
  flatField: FlatFieldProfile | null;
}

export function packRegion(source: RegionSource, width: number, height: number, turns: number, rect: PixelRect, reduced = false) {
  const { path, mirror, flatField } = source;
  const grid = flatField && { gridWidth: flatField.gridWidth, gridHeight: flatField.gridHeight };
  return packNativeRequest({
    id: 'region', path, width, height, mirror, flatField: grid, region: { ...rect, turns, reduced },
  }, { ...flatFieldParts(flatField && getFlatFieldTables(flatField)), density: new Float32Array() });
}

// A one-shot reply port keeps concurrent reads independent, including across
// worker restarts. Only the main window has access to the desktop bridge.
export function readNative(body: Uint8Array<ArrayBuffer> | string | BandRequest): Promise<ArrayBuffer> {
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    port1.onmessage = ({ data }) => {
      port1.close();
      if (data instanceof ArrayBuffer) resolve(data);
      else reject(new Error(String(data)));
    };
    const binary = body instanceof Uint8Array ? body : typeof body === 'string' ? null
      : 'preview' in body ? body.preview : 'prepare' in body ? body.prepare : null;
    self.postMessage({ nativeRead: body, port: port2 }, { transfer: binary ? [port2, binary.buffer] : [port2] });
  });
}

export type BandRequest = { preview: Uint8Array<ArrayBuffer> } | { prepare: Uint8Array<ArrayBuffer> } | { id: string; first: number; count: number };

export async function readBands(
  source: RegionSource, width: number, height: number,
  geometry: import('./nativeExport').NativeExportDescription['geometry'],
  marks: import('../types').DustMark[],
) {
  const { path, mirror, flatField } = source;
  const id = crypto.randomUUID();
  const grid = flatField && { gridWidth: flatField.gridWidth, gridHeight: flatField.gridHeight };
  const prepare = packNativeRequest({
    id, path, width, height, geometry, marks, mirror, flatField: grid, format: 'tiff',
    spatial: { noiseReduction: 0, sharpenRadius: 0, sharpenAmount: 0 },
  }, {
    parameters: new Float64Array(), curves: new Float32Array(), head: new Uint8Array(),
    ...flatFieldParts(flatField && getFlatFieldTables(flatField)),
  });
  const { crop } = geometry;
  const data = new Float32Array(crop.width * crop.height * 3);
  await readNative({ prepare });
  try {
    for (let first = 0; first < crop.height; first += 256) {
      const count = Math.min(256, crop.height - first);
      const band = await readNative({ id, first, count });
      if (band.byteLength !== count * crop.width * 12) throw new Error('Incomplete export band.');
      data.set(new Float32Array(band), first * crop.width * 3);
    }
  } catch (error) {
    await readNative({ id, first: 0, count: 0 }).catch(() => undefined);
    throw error;
  }
  return { data, width: crop.width, height: crop.height, channels: 3 as const };
}
