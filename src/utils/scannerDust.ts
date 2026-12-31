import type { SpotDustMark } from '../types';
import { type DustSource, nameMark } from './dustSearch';
import { requireImageKernels } from './imageKernels';

// Dust on the scanner or camera instead of the film. It is found by comparing
// the traces of several frames, in crates/darkslide-core/src/scanner_dust.rs.

export interface ScanTrace {
  scanWidth: number;
  scanHeight: number;
  width: number;
  height: number;
  /** Scan pixels between two values. */
  step: number;
  /** Density above the surroundings. */
  detail: Int8Array;
  /** How uneven the surroundings are. */
  spread: Uint8Array;
}

// The same sizes as in scanner_dust.rs.
const GRID = 1500;
const STRIDE = 2;

const getBlock = (width: number, height: number) => Math.max(1, Math.round(Math.max(width, height) / GRID));

export function getTraceSize(scanWidth: number, scanHeight: number) {
  const block = getBlock(scanWidth, scanHeight);
  const across = (size: number) => Math.floor(Math.floor(size / block) / STRIDE);
  return { width: across(scanWidth), height: across(scanHeight), step: block * STRIDE };
}

export function traceScan(source: DustSource): ScanTrace {
  const size = getTraceSize(source.width, source.height);
  const bytes = requireImageKernels().traceScan(source);
  const count = size.width * size.height;
  return {
    scanWidth: source.width, scanHeight: source.height, ...size,
    detail: new Int8Array(bytes.buffer, 0, count), spread: new Uint8Array(bytes.buffer, count, count),
  };
}

/**
 * Dust that lies at the same place in several scans, where it shows in `target`.
 * `others` may hold any scans; only those of the same size are compared.
 */
export function findScannerDust(target: ScanTrace, others: ScanTrace[], maxRadius = Infinity): SpotDustMark[] {
  const { scanWidth, scanHeight, detail } = target;
  const frames = [target, ...others.filter((other) => other !== target && other.scanWidth === scanWidth && other.scanHeight === scanHeight)];
  // Too few to tell dust from the picture.
  if (frames.length < 4) return [];
  const traces = new Uint8Array(frames.length * detail.length * 2);
  frames.forEach((frame, index) => {
    const start = index * detail.length * 2;
    traces.set(new Uint8Array(frame.detail.buffer, frame.detail.byteOffset, detail.length), start);
    traces.set(frame.spread, start + detail.length);
  });
  return requireImageKernels().findScannerDust(traces, scanWidth, scanHeight, maxRadius).map((spot) => ({ kind: 'spot', ...nameMark(spot) }));
}
