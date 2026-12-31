import { SpotDustMark } from '../types';
import type { DustSource } from './dustEvidence';

// Dust on the scanner or camera instead of the film: on the light, the holder
// glass, the lens or the sensor. It stays at the same place while the film moves
// past, so it shows as soon as the fine detail of several frames is averaged:
// the pictures cancel out and it remains. That also finds it where one frame
// alone says nothing, over busy ground.
//
// Each frame leaves a small trace when it is read, which outlives its pixels.

// Blocks of about 1/1500 of the scan; the trace keeps every second one.
const GRID = 1500;
const STRIDE = 2;
// The surroundings of a block: a square ring, in blocks.
const RING_INNER = 7;
const RING_OUTER = 12;
const DETAIL_UNIT = 0.002;
const SPREAD_UNIT = 0.001;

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

const getBlock = (width: number, height: number) => Math.max(1, Math.round(Math.max(width, height) / GRID));

export function getTraceSize(scanWidth: number, scanHeight: number) {
  const block = getBlock(scanWidth, scanHeight);
  const across = (size: number) => Math.floor(Math.floor(size / block) / STRIDE);
  return { width: across(scanWidth), height: across(scanHeight), step: block * STRIDE };
}

// Copied in crates/darkslide-core/src/scan_trace.rs, which must give the same numbers.
export function traceScan(source: DustSource, table: Float32Array): ScanTrace {
  const { data, channels } = source;
  const block = getBlock(source.width, source.height);
  const columns = Math.floor(source.width / block);
  const rows = Math.floor(source.height / block);
  const line = columns + 1;
  // Running sums, so that any square costs four reads.
  const sums = new Float64Array(line * (rows + 1));
  const squares = new Float64Array(line * (rows + 1));
  const share = 1 / (block * block * 3);
  for (let y = 0; y < rows; y += 1) {
    let sum = 0;
    let square = 0;
    for (let x = 0; x < columns; x += 1) {
      let value = 0;
      for (let row = 0; row < block; row += 1) {
        let offset = ((y * block + row) * source.width + x * block) * channels;
        for (let column = 0; column < block; column += 1, offset += channels) {
          value += table[data[offset]] + table[data[offset + 1]] + table[data[offset + 2]];
        }
      }
      value *= share;
      sum += value;
      square += value * value;
      const at = (y + 1) * line + x + 1;
      sums[at] = sums[at - line] + sum;
      squares[at] = squares[at - line] + square;
    }
  }
  const box = (values: Float64Array, x: number, y: number, reach: number) => (
    values[(y + reach + 1) * line + x + reach + 1] - values[(y - reach) * line + x + reach + 1]
    - values[(y + reach + 1) * line + x - reach] + values[(y - reach) * line + x - reach]
  );

  const { width, height, step } = getTraceSize(source.width, source.height);
  const detail = new Int8Array(width * height);
  // Out of reach near the rim: too uneven to say anything.
  const spread = new Uint8Array(width * height).fill(255);
  const count = (RING_OUTER * 2 + 1) ** 2 - (RING_INNER * 2 + 1) ** 2;
  for (let y = 0; y < height; y += 1) {
    const row = y * STRIDE;
    if (row < RING_OUTER || row >= rows - RING_OUTER) continue;
    for (let x = 0; x < width; x += 1) {
      const column = x * STRIDE;
      if (column < RING_OUTER || column >= columns - RING_OUTER) continue;
      const mean = (box(sums, column, row, RING_OUTER) - box(sums, column, row, RING_INNER)) / count;
      const variance = (box(squares, column, row, RING_OUTER) - box(squares, column, row, RING_INNER)) / count - mean * mean;
      const added = (box(sums, column, row, 1) / 9 - mean) / DETAIL_UNIT;
      detail[y * width + x] = Math.max(-127, Math.min(127, Math.round(added)));
      spread[y * width + x] = Math.min(255, Math.round(Math.sqrt(Math.max(0, variance)) / SPREAD_UNIT));
    }
  }
  return { scanWidth: source.width, scanHeight: source.height, width, height, step, detail, spread };
}

// Two pictures of the same scene, or one frame scanned twice, agree everywhere
// and would make every detail look like dust. They count as one.
const SAME_SCENE = 0.25;

export function likeness(one: ScanTrace, other: ScanTrace) {
  let product = 0;
  let first = 0;
  let second = 0;
  const { width, height } = one;
  // Away from the rim, where the holder and the frame's edge are always alike.
  for (let y = Math.round(height * 0.15); y < height * 0.85; y += 3) {
    for (let x = Math.round(width * 0.15); x < width * 0.85; x += 3) {
      const at = y * width + x;
      const a = Math.max(-2, Math.min(2, (one.detail[at] * 2) / (one.spread[at] + 2)));
      const b = Math.max(-2, Math.min(2, (other.detail[at] * 2) / (other.spread[at] + 2)));
      product += a * b;
      first += a * a;
      second += b * b;
    }
  }
  return product / Math.max(1e-6, Math.sqrt(first * second));
}

const MIN_FRAMES = 4;
// Fainter dust cannot be seen in the picture.
const MIN_SIGNAL = 0.018;
// In the average. Dust that is not in every frame is weaker there.
const MIN_AVERAGE = 0.006;
// Smoother ground than this shows a speck of `MIN_SIGNAL` well enough to count.
const LEGIBLE_SPREAD = 0.03;
const MAX_REACH = 5;

/**
 * Dust that lies at the same place in several scans, where it shows in `target`.
 * `others` may hold any scans; only those of the same size are compared.
 */
export function findScannerDust(target: ScanTrace, others: ScanTrace[], maxRadius = Infinity): SpotDustMark[] {
  const { width, height, step } = target;
  const traces = [target];
  for (const other of others) {
    if (other === target || other.scanWidth !== target.scanWidth || other.scanHeight !== target.scanHeight) continue;
    if (traces.every((kept) => likeness(kept, other) < SAME_SCENE)) traces.push(other);
  }
  if (traces.length < MIN_FRAMES) return [];

  // Calm ground says most about what lies on it.
  const average = new Float32Array(width * height);
  const weights = new Float32Array(width * height);
  const weightOf = Float32Array.from({ length: 256 }, (_, spread) => (spread === 255 ? 0 : 1 / (spread * spread + 20)));
  for (const { detail, spread } of traces) {
    for (let at = 0; at < average.length; at += 1) {
      const weight = weightOf[spread[at]];
      // One very strong mark on a single frame must not carry the average.
      average[at] += Math.max(-75, Math.min(75, detail[at])) * weight;
      weights[at] += weight;
    }
  }
  for (let at = 0; at < average.length; at += 1) average[at] *= weights[at] > 0 ? DETAIL_UNIT / weights[at] : 0;

  const found: SpotDustMark[] = [];
  const diagonal = Math.hypot(target.scanWidth, target.scanHeight);
  const edge = MAX_REACH + 1;
  for (let y = edge; y < height - edge; y += 1) {
    for (let x = edge; x < width - edge; x += 1) {
      const at = y * width + x;
      const top = average[at];
      if (top < MIN_AVERAGE) continue;
      let isTop = true;
      for (let row = -3; row <= 3 && isTop; row += 1) {
        for (let column = -3; column <= 3 && isTop; column += 1) {
          const value = average[at + row * width + column];
          isTop = value < top || (value === top && row * width + column >= 0);
        }
      }
      if (!isTop) continue;

      const readings = traces.filter((trace) => trace.spread[at] * SPREAD_UNIT <= LEGIBLE_SPREAD)
        .map((trace) => trace.detail[at] * DETAIL_UNIT)
        .sort((left, right) => left - right);
      if (readings.length < MIN_FRAMES) continue;
      // Dust blocks the same share of the light in every frame it is in. It may
      // have settled halfway through the roll, so not all need to show it.
      const signal = readings[Math.floor((readings.length - 1) * 0.75)];
      if (signal < MIN_SIGNAL) continue;
      const agreeing = readings.filter((value) => Math.abs(value - signal) <= signal * 0.25 + 0.004).length;
      if (agreeing < MIN_FRAMES || agreeing < readings.length * 0.3) continue;

      // It must show in this frame: not lost in detail, and really there.
      const own = target.detail[at] * DETAIL_UNIT;
      const spread = target.spread[at] * SPREAD_UNIT;
      if (spread > signal * 0.6 || Math.abs(own - signal) > signal * 0.3 + spread + 0.004) continue;

      // Round and small. Long shapes are the holder's edge or a hair.
      const joined = new Set([at]);
      let farthest = 0;
      for (const cell of joined) {
        const column = cell % width;
        farthest = Math.max(farthest, Math.hypot(column - x, (cell - column) / width - y));
        if (farthest > MAX_REACH) break;
        for (const next of [cell - 1, cell + 1, cell - width, cell + width]) if (average[next] > top / 2) joined.add(next);
      }
      const diameter = 2 * Math.sqrt(joined.size / Math.PI);
      if (farthest > MAX_REACH || farthest > diameter * 0.95) continue;
      if ((diameter * step) / 2 > maxRadius) continue;

      // Between the values of the trace, by the slope on either side.
      const shift = (before: number, after: number) => Math.max(-0.5, Math.min(0.5, (after - before) / (2 * Math.max(1e-6, 2 * top - before - after))));
      const cx = (x + shift(average[at - 1], average[at + 1])) * step + step / STRIDE / 2;
      const cy = (y + shift(average[at - width], average[at + width])) * step + step / STRIDE / 2;
      found.push({
        id: `dust-auto-${crypto.randomUUID()}`,
        kind: 'spot',
        source: 'auto',
        cx: cx / target.scanWidth,
        cy: cy / target.scanHeight,
        // Out to where the soft edge has faded.
        radius: (Math.max(farthest, diameter / 2) * 1.5 * step + step / 2) / diagonal,
      });
    }
  }
  return found;
}
