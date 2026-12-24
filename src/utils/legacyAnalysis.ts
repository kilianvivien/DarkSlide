// The film base and flare analysis of DarkSlide 1.3, frozen. Edits saved by
// 1.3 do not store their analysis, so reopening one runs this again to give
// the same picture. Do not improve it: new images use filmBaseFinder.ts.
import type { FilmBaseEstimate, FilmBaseSample } from '../types';
import { clamp } from './math';

const LEGACY = {
  minPlausibleLuminance: 96,
  minRegionFraction: 0.005,
  maxRegionStdDev: 14,
  inFrameConfidenceCap: 0.55,
} as const;

const ANALYSIS_GRID_TARGET = 200;      // max cells per axis
const ANALYSIS_MAX_SAMPLES = 260_000;  // bound per-import pixel reads
const LUMINANCE_R = 0.299;
const LUMINANCE_G = 0.587;
const LUMINANCE_B = 0.114;

interface AnalysisCell {
  r: number;      // mean channel value, 0..255 float
  g: number;
  b: number;
  lum: number;
  stdDev: number; // max per-channel std-dev inside the cell
  count: number;
  touchesInner: boolean; // cell lies (partly) in the 3–12% rebate band
  scanned: boolean;      // cell had at least one sampled border/rebate pixel
}

// Per-channel mode-cluster mean over a set of cell means: reuse the historical
// 64-bin mode + ±10 averaging so a clean uniform border reproduces the exact
// legacy sample value.
function modeClusterMean(values: number[]): number {
  const BIN_COUNT = 64;
  const BIN_WIDTH = 256 / BIN_COUNT;
  const CLUSTER_RADIUS = 10;
  const bins = new Uint32Array(BIN_COUNT);
  for (const value of values) {
    bins[Math.min(BIN_COUNT - 1, Math.max(0, Math.floor(value / BIN_WIDTH)))] += 1;
  }
  let modeBin = 0;
  for (let index = 1; index < BIN_COUNT; index += 1) {
    if (bins[index] > bins[modeBin]) modeBin = index;
  }
  const modeCenter = (modeBin + 0.5) * BIN_WIDTH;
  let sum = 0;
  let count = 0;
  for (const value of values) {
    if (Math.abs(value - modeCenter) <= CLUSTER_RADIUS) {
      sum += value;
      count += 1;
    }
  }
  if (count === 0) {
    return values.reduce((acc, value) => acc + value, 0) / Math.max(1, values.length);
  }
  return sum / count;
}

const DARK_SCAN_MIN_LUMINANCE = 32;

function percentileSample(cells: AnalysisCell[], percentile: number): FilmBaseSample {
  const collect = (channel: 'r' | 'g' | 'b') => {
    const values = cells.map((cell) => cell[channel]).sort((left, right) => left - right);
    const index = clamp(Math.floor(values.length * percentile), 0, values.length - 1);
    return clamp(Math.round(values[index] ?? 0), 1, 255);
  };
  return { r: collect('r'), g: collect('g'), b: collect('b') };
}

// 4-connected clustering over candidate cells, shared by the border-band
// estimator and the borderless in-frame fallback.
function clusterCandidateCells(
  cells: AnalysisCell[],
  gridW: number,
  gridH: number,
  isCandidate: (cell: AnalysisCell) => boolean,
): number[][] {
  const cellCount = gridW * gridH;
  const clusterId = new Int32Array(cellCount).fill(-1);
  const clusters: number[][] = [];
  const stack: number[] = [];
  for (let start = 0; start < cellCount; start += 1) {
    if (clusterId[start] !== -1 || !isCandidate(cells[start])) continue;
    const id = clusters.length;
    const members: number[] = [];
    clusterId[start] = id;
    stack.push(start);
    while (stack.length > 0) {
      const current = stack.pop()!;
      members.push(current);
      const cx = current % gridW;
      const cy = Math.floor(current / gridW);
      const neighbors = [
        cx > 0 ? current - 1 : -1,
        cx < gridW - 1 ? current + 1 : -1,
        cy > 0 ? current - gridW : -1,
        cy < gridH - 1 ? current + gridW : -1,
      ];
      for (const neighbor of neighbors) {
        if (neighbor >= 0 && clusterId[neighbor] === -1 && isCandidate(cells[neighbor])) {
          clusterId[neighbor] = id;
          stack.push(neighbor);
        }
      }
    }
    clusters.push(members);
  }
  return clusters;
}

// Borderless-scan fallback: pick the brightest low-texture interior cluster as
// the Dmin proxy. Scoring is brightness-first (unlike the border estimator's
// uniformity-first weights) because in-frame the discriminating evidence for
// clear base is brightness, not coverage.
function estimateInFrameBase(
  interiorCells: AnalysisCell[],
  gridW: number,
  gridH: number,
  scannedInteriorCells: AnalysisCell[],
  isCandidate: (cell: AnalysisCell) => boolean,
): FilmBaseEstimate | null {
  if (scannedInteriorCells.length < 8) {
    return null;
  }
  const clusters = clusterCandidateCells(interiorCells, gridW, gridH, isCandidate);
  const minClusterCells = Math.max(1, Math.round(scannedInteriorCells.length * LEGACY.minRegionFraction));
  const survivors = clusters.filter((members) => members.length >= minClusterCells);
  if (survivors.length === 0) {
    return null;
  }

  let best: number[] | null = null;
  let bestScore = -1;
  for (const members of survivors) {
    let lumSum = 0;
    let stdSum = 0;
    for (const index of members) {
      lumSum += interiorCells[index].lum;
      stdSum += interiorCells[index].stdDev;
    }
    const meanLum = lumSum / members.length;
    const meanStd = stdSum / members.length;
    const clusterFraction = members.length / scannedInteriorCells.length;
    const sizeScore = Math.min(1, clusterFraction / (4 * LEGACY.minRegionFraction));
    const uniformityScore = clamp(1 - meanStd / LEGACY.maxRegionStdDev, 0, 1);
    const brightnessScore = clamp(
      (meanLum - LEGACY.minPlausibleLuminance) / (255 - LEGACY.minPlausibleLuminance),
      0,
      1,
    );
    const score = 0.5 * brightnessScore + 0.3 * uniformityScore + 0.2 * sizeScore;
    if (score > bestScore) {
      bestScore = score;
      best = members;
    }
  }
  if (!best) {
    return null;
  }

  const sample: FilmBaseSample = {
    r: clamp(Math.round(modeClusterMean(best.map((index) => interiorCells[index].r))), 1, 255),
    g: clamp(Math.round(modeClusterMean(best.map((index) => interiorCells[index].g))), 1, 255),
    b: clamp(Math.round(modeClusterMean(best.map((index) => interiorCells[index].b))), 1, 255),
  };

  return {
    sample,
    source: 'in-frame',
    confidence: Math.min(clamp(bestScore, 0, 1) * 0.85, LEGACY.inFrameConfidenceCap),
    rejectedCandidates: clusters.length - survivors.length,
    clamped: false,
  };
}

// Dark-scan fallback: a camera RAW exposed for the image can leave clear film
// base below the absolute `minPlausibleLuminance` floor (an orange mask
// scanned around 105/96/43 has a luminance near 94), so no candidate survives
// and the render falls back to the percentile sample. Clear base is still the
// brightest smooth area of a negative, so retry over the whole frame (border
// band and interior, which finds the gap between two frames on a two-up scan)
// with a floor relative to the frame's own bright end. Only runs when that
// floor is below the absolute one, and only when the bright end clearly stands
// out from the median, so a uniformly dark frame still gets the fallback.
function estimateDarkScanBase(
  cells: AnalysisCell[],
  interiorCells: AnalysisCell[],
  gridW: number,
  gridH: number,
): FilmBaseEstimate | null {
  const merged: AnalysisCell[] = cells.map((cell, index) => {
    const interior = interiorCells[index];
    if (!cell.scanned) return interior;
    if (!interior.scanned) return cell;
    return interior.count > cell.count ? interior : cell;
  });
  const scanned = merged.filter((cell) => cell.scanned);
  if (scanned.length < 8) {
    return null;
  }
  const luminances = scanned.map((cell) => cell.lum).sort((left, right) => left - right);
  const brightLum = luminances[clamp(Math.floor(luminances.length * 0.995), 0, luminances.length - 1)];
  const medianLum = luminances[Math.floor(luminances.length / 2)];
  const floor = Math.max(DARK_SCAN_MIN_LUMINANCE, brightLum * 0.8);
  if (floor >= LEGACY.minPlausibleLuminance || brightLum < medianLum * 1.25) {
    return null;
  }
  const isDarkScanCandidate = (cell: AnalysisCell) => (
    cell.scanned
    && cell.lum >= floor
    && cell.stdDev <= LEGACY.maxRegionStdDev
    && Math.min(cell.r, cell.g, cell.b) < 250
  );
  return estimateInFrameBase(merged, gridW, gridH, scanned, isDarkScanCandidate);
}

// Region-based, confidence-scored clear-film-base estimator. Parameterized by a
// channel scale so the 8-bit (scale 1) and 16-bit (scale 255/65535) paths share
// one implementation. Reads at most ANALYSIS_MAX_SAMPLES pixels regardless of
// source resolution.
export function estimateLegacyFilmBase(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  stride: number,
  channelScale: number,
): FilmBaseEstimate | null {
  if (width < 8 || height < 8 || pixels.length < width * height * stride) {
    return null;
  }

  const minDimension = Math.min(width, height);
  const outerInsetPx = Math.max(2, minDimension * 0.03);
  const innerInsetPx = Math.max(outerInsetPx + 1, minDimension * 0.12);

  const cellSize = Math.max(1, Math.ceil(Math.max(width, height) / ANALYSIS_GRID_TARGET));
  const gridW = Math.ceil(width / cellSize);
  const gridH = Math.ceil(height / cellSize);
  const cellCount = gridW * gridH;

  const sumR = new Float64Array(cellCount);
  const sumG = new Float64Array(cellCount);
  const sumB = new Float64Array(cellCount);
  const sumSqR = new Float64Array(cellCount);
  const sumSqG = new Float64Array(cellCount);
  const sumSqB = new Float64Array(cellCount);
  const counts = new Uint32Array(cellCount);
  const touchesInner = new Uint8Array(cellCount);

  // Interior (beyond the 12% band) accumulates into its own set of cells so
  // the border-band statistics stay byte-identical to the border-only
  // estimator; the interior grid only feeds the borderless-scan fallback.
  const interiorSumR = new Float64Array(cellCount);
  const interiorSumG = new Float64Array(cellCount);
  const interiorSumB = new Float64Array(cellCount);
  const interiorSumSqR = new Float64Array(cellCount);
  const interiorSumSqG = new Float64Array(cellCount);
  const interiorSumSqB = new Float64Array(cellCount);
  const interiorCounts = new Uint32Array(cellCount);

  const pixelStep = Math.max(1, Math.round(Math.sqrt((width * height) / ANALYSIS_MAX_SAMPLES)));

  for (let y = 0; y < height; y += pixelStep) {
    const edgeY = Math.min(y, height - 1 - y);
    for (let x = 0; x < width; x += pixelStep) {
      const edgeDist = Math.min(x, width - 1 - x, edgeY);
      const cellIndex = Math.floor(y / cellSize) * gridW + Math.floor(x / cellSize);
      const sourceIndex = (y * width + x) * stride;
      const r = (pixels[sourceIndex] ?? 0) * channelScale;
      const g = (pixels[sourceIndex + 1] ?? 0) * channelScale;
      const b = (pixels[sourceIndex + 2] ?? 0) * channelScale;
      if (edgeDist > innerInsetPx) {
        // Interior image content — only a candidate for the borderless fallback.
        interiorSumR[cellIndex] += r;
        interiorSumG[cellIndex] += g;
        interiorSumB[cellIndex] += b;
        interiorSumSqR[cellIndex] += r * r;
        interiorSumSqG[cellIndex] += g * g;
        interiorSumSqB[cellIndex] += b * b;
        interiorCounts[cellIndex] += 1;
        continue;
      }
      sumR[cellIndex] += r;
      sumG[cellIndex] += g;
      sumB[cellIndex] += b;
      sumSqR[cellIndex] += r * r;
      sumSqG[cellIndex] += g * g;
      sumSqB[cellIndex] += b * b;
      counts[cellIndex] += 1;
      if (edgeDist > outerInsetPx) {
        touchesInner[cellIndex] = 1;
      }
    }
  }

  const cells: AnalysisCell[] = new Array(cellCount);
  const scannedCells: AnalysisCell[] = [];
  const stdDevOf = (sum: number, sumSq: number, n: number) => {
    const meanValue = sum / n;
    return Math.sqrt(Math.max(0, sumSq / n - meanValue * meanValue));
  };

  for (let index = 0; index < cellCount; index += 1) {
    const n = counts[index];
    if (n === 0) {
      cells[index] = { r: 0, g: 0, b: 0, lum: 0, stdDev: Infinity, count: 0, touchesInner: false, scanned: false };
      continue;
    }
    const r = sumR[index] / n;
    const g = sumG[index] / n;
    const b = sumB[index] / n;
    const stdDev = Math.max(
      stdDevOf(sumR[index], sumSqR[index], n),
      stdDevOf(sumG[index], sumSqG[index], n),
      stdDevOf(sumB[index], sumSqB[index], n),
    );
    const cell: AnalysisCell = {
      r,
      g,
      b,
      lum: LUMINANCE_R * r + LUMINANCE_G * g + LUMINANCE_B * b,
      stdDev,
      count: n,
      touchesInner: touchesInner[index] === 1,
      scanned: true,
    };
    cells[index] = cell;
    scannedCells.push(cell);
  }

  const interiorCells: AnalysisCell[] = new Array(cellCount);
  const scannedInteriorCells: AnalysisCell[] = [];
  for (let index = 0; index < cellCount; index += 1) {
    const n = interiorCounts[index];
    if (n === 0) {
      interiorCells[index] = { r: 0, g: 0, b: 0, lum: 0, stdDev: Infinity, count: 0, touchesInner: false, scanned: false };
      continue;
    }
    const r = interiorSumR[index] / n;
    const g = interiorSumG[index] / n;
    const b = interiorSumB[index] / n;
    const stdDev = Math.max(
      stdDevOf(interiorSumR[index], interiorSumSqR[index], n),
      stdDevOf(interiorSumG[index], interiorSumSqG[index], n),
      stdDevOf(interiorSumB[index], interiorSumSqB[index], n),
    );
    const cell: AnalysisCell = {
      r,
      g,
      b,
      lum: LUMINANCE_R * r + LUMINANCE_G * g + LUMINANCE_B * b,
      stdDev,
      count: n,
      touchesInner: false,
      scanned: true,
    };
    interiorCells[index] = cell;
    scannedInteriorCells.push(cell);
  }

  if (scannedCells.length < 8) {
    return null;
  }

  // Candidate filter: bright enough, low texture, not blown out.
  const isCandidate = (cell: AnalysisCell) => (
    cell.scanned
    && cell.lum >= LEGACY.minPlausibleLuminance
    && cell.stdDev <= LEGACY.maxRegionStdDev
    && Math.min(cell.r, cell.g, cell.b) < 250
  );

  // 4-connected clustering over candidate cells.
  const clusters = clusterCandidateCells(cells, gridW, gridH, isCandidate);

  const minClusterCells = Math.max(1, Math.round(scannedCells.length * LEGACY.minRegionFraction));
  const survivors = clusters.filter((members) => members.length >= minClusterCells);
  const rejectedCandidates = clusters.length - survivors.length;

  if (survivors.length === 0) {
    // No clear base in the border band. Borderless-scan fallback: on a
    // negative, unexposed film base is the brightest thing in frame, so the
    // brightest low-texture interior patch is a usable Dmin proxy. Its
    // confidence is capped below `accept` so it is always used-but-flagged,
    // and the decode-time crush guard demotes a sample that would crush the
    // frame (the known bias: an in-frame patch can be slightly denser than
    // true base).
    const inFrame = estimateInFrameBase(interiorCells, gridW, gridH, scannedInteriorCells, isCandidate);
    if (inFrame) {
      return { ...inFrame, rejectedCandidates: inFrame.rejectedCandidates + clusters.length };
    }
    const darkScan = estimateDarkScanBase(cells, interiorCells, gridW, gridH);
    if (darkScan) {
      return { ...darkScan, rejectedCandidates: darkScan.rejectedCandidates + clusters.length };
    }
    // No trustworthy clear base anywhere — conservative bright-percentile
    // fallback so the render can never collapse to black. Fed by border and
    // interior cells so borderless scans use the whole frame's statistics.
    return {
      sample: percentileSample([...scannedCells, ...scannedInteriorCells], 0.995),
      source: 'low-confidence',
      confidence: 0,
      rejectedCandidates: clusters.length,
      clamped: false,
    };
  }

  let best: number[] = survivors[0];
  let bestConfidence = -1;
  let bestTouchesInner = false;
  for (const members of survivors) {
    let lumSum = 0;
    let stdSum = 0;
    let touchesInnerRing = false;
    for (const index of members) {
      lumSum += cells[index].lum;
      stdSum += cells[index].stdDev;
      if (cells[index].touchesInner) touchesInnerRing = true;
    }
    const meanLum = lumSum / members.length;
    const meanStd = stdSum / members.length;
    const clusterFraction = members.length / scannedCells.length;
    const sizeScore = Math.min(1, clusterFraction / (4 * LEGACY.minRegionFraction));
    const uniformityScore = clamp(1 - meanStd / LEGACY.maxRegionStdDev, 0, 1);
    const brightnessScore = clamp(
      (meanLum - LEGACY.minPlausibleLuminance) / (255 - LEGACY.minPlausibleLuminance),
      0,
      1,
    );
    const confidence = 0.3 * sizeScore + 0.4 * uniformityScore + 0.3 * brightnessScore;
    if (confidence > bestConfidence) {
      bestConfidence = confidence;
      best = members;
      bestTouchesInner = touchesInnerRing;
    }
  }

  const winningR = best.map((index) => cells[index].r);
  const winningG = best.map((index) => cells[index].g);
  const winningB = best.map((index) => cells[index].b);
  const sample: FilmBaseSample = {
    r: clamp(Math.round(modeClusterMean(winningR)), 1, 255),
    g: clamp(Math.round(modeClusterMean(winningG)), 1, 255),
    b: clamp(Math.round(modeClusterMean(winningB)), 1, 255),
  };

  return {
    sample,
    source: bestTouchesInner ? 'frame-rebate' : 'outer-border',
    confidence: clamp(bestConfidence, 0, 1),
    rejectedCandidates,
    clamped: false,
  };
}

export function estimateLegacyFlare(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): [number, number, number] {
  const totalPixels = Math.max(1, width * height);
  const target = Math.max(1, Math.ceil(totalPixels * 0.005));
  const histogramR = new Uint32Array(256);
  const histogramG = new Uint32Array(256);
  const histogramB = new Uint32Array(256);

  for (let index = 0; index < pixels.length; index += 4) {
    histogramR[pixels[index]] += 1;
    histogramG[pixels[index + 1]] += 1;
    histogramB[pixels[index + 2]] += 1;
  }

  return [
    percentileFromHistogram(histogramR, target),
    percentileFromHistogram(histogramG, target),
    percentileFromHistogram(histogramB, target),
  ];
}

function percentileFromHistogram(histogram: Uint32Array, target: number) {
  let cumulative = 0;

  for (let value = 0; value < histogram.length; value += 1) {
    cumulative += histogram[value];
    if (cumulative >= target) {
      return value;
    }
  }

  return 255;
}
