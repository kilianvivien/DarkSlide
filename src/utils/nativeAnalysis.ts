import type { PathDustMark, SpotDustMark } from '../types';
import { densityTableOf, type DustFindings, type DustScanOptions, type LineEvidence, looksForSoftSpots, type SpotEvidence } from './dustEvidence';
import { FILM_DENSITY } from './filmBaseFinder';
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
  return packNativeRequest({ ...scan, id: 'film-base', dust: null }, { ...flatFieldParts(map && getFlatFieldTables(map)), density: FILM_DENSITY });
}

/** `mirror`: the scan is described as the worker keeps it. */
export function packOverviewRequest(path: string, width: number, height: number, flatField: FlatFieldProfile | null, mirror: boolean, sizes: PreviewSize[]) {
  const map = flatField && flatFieldMatches(flatField, width, height) ? flatField : null;
  const scan: ScanDescription = { path, width, height, mirror, flatField: map && { gridWidth: map.gridWidth, gridHeight: map.gridHeight } };
  return packNativeRequest(
    { ...scan, id: 'overview', dust: null, overview: { previews: sizes.map((size) => [size.width, size.height]), ...getSampleSteps(width, height) } },
    { ...flatFieldParts(map && getFlatFieldTables(map)), density: densityTableOf(65536) },
  );
}

/** All the desktop engine and `judgeDust` need to look for dust, from the worker. */
export interface NativeDustPlan {
  scan: ScanDescription;
  flatFieldTables: FlatFieldTables | null;
  density: Float32Array;
  /** Density of clear film. Null when unknown: the engine then measures it. */
  base: [number, number, number] | null;
  options: DustScanOptions & Required<Pick<DustScanOptions, 'bounds'>>;
  scannerDust: SpotDustMark[];
}

type Unnamed<T> = Omit<T, 'id' | 'source'>;
export interface NativeDustFindings {
  proposals: Array<{ mark: Unnamed<SpotDustMark>; evidence: SpotEvidence } | { mark: Unnamed<PathDustMark>; evidence: LineEvidence }>;
  soft: Array<Unnamed<SpotDustMark>>;
}

export function packDustRequest(id: string, { scan, flatFieldTables, density, base, options }: NativeDustPlan) {
  const { bounds, isSlide = false, maxRadius, mode } = options;
  return packNativeRequest(
    { ...scan, id, dust: { base, isSlide, maxRadius, mode, soft: looksForSoftSpots(options), bounds } },
    { ...flatFieldParts(flatFieldTables), density },
  );
}

export function nameFindings({ proposals, soft }: NativeDustFindings): DustFindings {
  const named = <T extends object>(mark: T) => ({ ...mark, id: `dust-auto-${crypto.randomUUID()}`, source: 'auto' as const });
  return {
    proposals: proposals.map(({ mark, evidence }) => ({ mark: named(mark), evidence })) as DustFindings['proposals'],
    soft: soft.map(named) as SpotDustMark[],
  };
}
