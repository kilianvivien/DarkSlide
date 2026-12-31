import type { DustAutoDetectMode, DustMark, DustPathPoint, FilmBaseSample, SpotDustMark } from '../types';
import type { ProgressReport } from './activityStore';
import { requireImageKernels } from './imageKernels';

// Looking for dust, hairs and scratches. The search and the decisions are in
// Rust, crates/darkslide-core/src/dust_search.rs and dust_judge.rs. The desktop
// app runs them on RAWs itself, and a worker runs them through WebAssembly for
// everything else. Both get the same request.

export interface DustSource {
  data: Uint16Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels: 3 | 4;
}

export interface DustBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Low repairs only the surest marks and suggests nothing. High repairs the same
// marks as normal and suggests more.
export type DustLevel = 'low' | 'normal' | 'high';

export const DUST_LEVEL_SENSITIVITY: Record<DustLevel, number> = { low: 20, normal: 50, high: 80 };

export function getDustLevel(sensitivity: number): DustLevel {
  if (sensitivity < 35) return 'low';
  return sensitivity > 65 ? 'high' : 'normal';
}

/** The crop, see `getDustView`. */
export interface DustView extends DustBounds {
  cosine: number;
  sine: number;
  rotatedWidth: number;
  rotatedHeight: number;
}

export interface DustScanOptions {
  sensitivity: number;
  maxRadius: number;
  mode: DustAutoDetectMode;
  filmBase: FilmBaseSample | null;
  isSlide?: boolean;
  // The part of the scan to look at, in source pixels.
  bounds?: DustBounds;
  // Leaves out marks outside it. The bounds of a rotated crop reach past its corners.
  view?: DustView;
  // Marks already known from the other frames, see `findScannerDust`.
  scannerDust?: SpotDustMark[];
}

export type FoundSpot = Pick<SpotDustMark, 'cx' | 'cy' | 'radius'>;

/** The same as `Request` in dust_search.rs. */
export interface DustRequest {
  level: DustLevel;
  mode: DustAutoDetectMode;
  maxRadius: number;
  filmBase: FilmBaseSample | null;
  isSlide: boolean;
  bounds: DustBounds;
  view: DustView | null;
  scannerDust: FoundSpot[];
}

type FoundMark = ({ kind: 'spot' } & FoundSpot) | { kind: 'path'; points: DustPathPoint[]; radius: number; widthAlongPath: number[] };
/** The same as `DustReport` in dust_judge.rs, which also says why a mark is doubtful. */
export interface DustReport {
  repair: FoundMark[];
  review: Array<{ mark: FoundMark }>;
}

export function getDustRequest({ width, height }: Pick<DustSource, 'width' | 'height'>, options: DustScanOptions): DustRequest {
  const { sensitivity, maxRadius, mode, filmBase, isSlide = false, bounds = { x: 0, y: 0, width, height }, view = null, scannerDust = [] } = options;
  return {
    level: getDustLevel(sensitivity), mode, maxRadius, filmBase, isSlide, bounds, view,
    scannerDust: scannerDust.map(({ cx, cy, radius }) => ({ cx, cy, radius })),
  };
}

export const nameMark = <T extends object>(mark: T) => ({ ...mark, id: `dust-auto-${crypto.randomUUID()}`, source: 'auto' as const });

/** The marks as the app keeps them. Suggestions wait for the user. */
export function toDustMarks({ repair, review }: DustReport): DustMark[] {
  return [...repair.map(nameMark), ...review.map(({ mark }) => ({ ...nameMark(mark), review: true as const }))];
}

export function findDust(source: DustSource, options: DustScanOptions, report?: ProgressReport): DustMark[] {
  return toDustMarks(requireImageKernels().searchDust(source, getDustRequest(source, options), report));
}
