import type { PixelRect } from './highDepthGeometry';
import { getFlatFieldTables, type FlatFieldProfile } from './flatField';
import { flatFieldParts, packNativeRequest } from './nativeExport';

export interface RegionSource {
  path: string;
  mirror: boolean;
  flatField: FlatFieldProfile | null;
}

export function packRegion(source: RegionSource, width: number, height: number, turns: number, rect: PixelRect) {
  const { path, mirror, flatField } = source;
  const grid = flatField && { gridWidth: flatField.gridWidth, gridHeight: flatField.gridHeight };
  return packNativeRequest({
    id: 'region', path, width, height, mirror, flatField: grid, region: { ...rect, turns },
  }, { ...flatFieldParts(flatField && getFlatFieldTables(flatField)), density: new Float32Array() });
}

// A one-shot reply port keeps concurrent reads independent, including across
// worker restarts. Only the main window has access to the desktop bridge.
export function readNative(body: Uint8Array<ArrayBuffer> | string): Promise<ArrayBuffer> {
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    port1.onmessage = ({ data }) => {
      port1.close();
      if (data instanceof ArrayBuffer) resolve(data);
      else reject(new Error(String(data)));
    };
    self.postMessage({ nativeRead: body, port: port2 }, { transfer: typeof body === 'string' ? [port2] : [port2, body.buffer] });
  });
}
