import type { DustRequest } from './dustSearch';
import { type FlatFieldProfile, flatFieldMatches, getFlatFieldTables } from './flatField';
import { flatFieldParts, type FlatFieldTables, packNativeRequest } from './nativeExport';
import type { PreviewSize } from './previewLevels';
import { getSampleSteps } from './scanSamples';

// What the desktop engine is asked to measure on a RAW, and its answers. Read by
// `Description` in src-tauri/src/analysis.rs. `nativeEngine.ts` sends the requests.

interface ScanDescription {
  path: string;
  width: number;
  height: number;
  mirror: boolean;
  flatField: { gridWidth: number; gridHeight: number } | null;
}

export function packFilmBaseRequest(path: string, width: number, height: number, flatField: FlatFieldProfile | null) {
  const map = flatField && flatFieldMatches(flatField, width, height) ? flatField : null;
  // Measured before the scan is mirrored, as in `createWorkerDecodeRequestFromRaw`.
  const scan: ScanDescription = { path, width, height, mirror: false, flatField: map && { gridWidth: map.gridWidth, gridHeight: map.gridHeight } };
  return packNativeRequest({ ...scan, id: 'film-base', dust: null }, flatFieldParts(map && getFlatFieldTables(map)));
}

/** `mirror`: the scan is described as the worker keeps it. */
export function packOverviewRequest(path: string, width: number, height: number, flatField: FlatFieldProfile | null, mirror: boolean, sizes: PreviewSize[]) {
  const map = flatField && flatFieldMatches(flatField, width, height) ? flatField : null;
  const scan: ScanDescription = { path, width, height, mirror, flatField: map && { gridWidth: map.gridWidth, gridHeight: map.gridHeight } };
  return packNativeRequest(
    { ...scan, id: 'overview', dust: null, overview: { previews: sizes.map((size) => [size.width, size.height]), ...getSampleSteps(width, height) } },
    flatFieldParts(map && getFlatFieldTables(map)),
  );
}

/** All the desktop engine needs to look for dust, from the worker. */
export interface NativeDustPlan {
  scan: ScanDescription;
  flatFieldTables: FlatFieldTables | null;
  request: DustRequest;
}

export function packDustRequest(id: string, { scan, flatFieldTables, request }: NativeDustPlan) {
  return packNativeRequest({ ...scan, id, dust: request }, flatFieldParts(flatFieldTables));
}
