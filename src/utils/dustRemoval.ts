import { DustMark, DustRemovalSettings, PathDustMark, SpotDustMark } from '../types';
import { getRepairMarks } from './dustReview';
import { clamp } from './math';

const TAU = Math.PI * 2;

// 8-bit RGBA from a canvas, or 16-bit RGB from the high-depth source. Both are
// read on a 0-255 scale so the repair behaves the same at either depth.
type DustPixels = Uint8ClampedArray | Uint16Array;

function strideOf(data: DustPixels) {
  return data.BYTES_PER_ELEMENT === 2 ? 3 : 4;
}

function readSample(data: DustPixels, index: number) {
  return data.BYTES_PER_ELEMENT === 2 ? data[index] / 257 : data[index];
}

function writeSample(data: DustPixels, index: number, value: number) {
  const scale = data.BYTES_PER_ELEMENT === 2 ? 257 : 1;
  data[index] = Math.round(clamp(value, 0, 255) * scale);
}

type BoundarySample = {
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
  luma: number;
  gradient: number;
  weight: number;
};

type MeanColor = {
  r: number;
  g: number;
  b: number;
};

type PatchStats = MeanColor & {
  gradient: number;
};

function getMarkRadius(mark: DustMark) {
  return mark.radius;
}

function sortMarksLargestFirst(marks: DustMark[]) {
  return [...marks].sort((left, right) => getMarkRadius(right) - getMarkRadius(left));
}

function computeGradientAt(data: DustPixels, width: number, height: number, x: number, y: number) {
  const left = clamp(x - 1, 0, width - 1);
  const right = clamp(x + 1, 0, width - 1);
  const top = clamp(y - 1, 0, height - 1);
  const bottom = clamp(y + 1, 0, height - 1);

  const leftIndex = (y * width + left) * strideOf(data);
  const rightIndex = (y * width + right) * strideOf(data);
  const topIndex = (top * width + x) * strideOf(data);
  const bottomIndex = (bottom * width + x) * strideOf(data);

  const leftLuma = (
    readSample(data, leftIndex) * 0.299
    + readSample(data, leftIndex + 1) * 0.587
    + readSample(data, leftIndex + 2) * 0.114
  ) / 255;
  const rightLuma = (
    readSample(data, rightIndex) * 0.299
    + readSample(data, rightIndex + 1) * 0.587
    + readSample(data, rightIndex + 2) * 0.114
  ) / 255;
  const topLuma = (
    readSample(data, topIndex) * 0.299
    + readSample(data, topIndex + 1) * 0.587
    + readSample(data, topIndex + 2) * 0.114
  ) / 255;
  const bottomLuma = (
    readSample(data, bottomIndex) * 0.299
    + readSample(data, bottomIndex + 1) * 0.587
    + readSample(data, bottomIndex + 2) * 0.114
  ) / 255;

  return Math.hypot(rightLuma - leftLuma, bottomLuma - topLuma);
}

function buildBoundarySamples(
  data: DustPixels,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
): BoundarySample[] {
  const samples: BoundarySample[] = [];
  const innerRadius = Math.max(1, radius * 0.82);
  const outerRadius = Math.max(innerRadius + 1, radius * 1.26);
  const perimeterEstimate = Math.max(16, Math.round(TAU * outerRadius));

  for (let index = 0; index < perimeterEstimate; index += 1) {
    const angle = (index / perimeterEstimate) * TAU;
    for (const sampleRadius of [innerRadius, (innerRadius + outerRadius) * 0.5, outerRadius]) {
      const x = Math.round(cx + Math.cos(angle) * sampleRadius);
      const y = Math.round(cy + Math.sin(angle) * sampleRadius);
      if (x < 0 || y < 0 || x >= width || y >= height) {
        continue;
      }

      const pixelIndex = (y * width + x) * strideOf(data);
      const normalizedDistance = (sampleRadius - innerRadius) / Math.max(outerRadius - innerRadius, 1);
      samples.push({
        x,
        y,
        r: readSample(data, pixelIndex),
        g: readSample(data, pixelIndex + 1),
        b: readSample(data, pixelIndex + 2),
        luma: (
          readSample(data, pixelIndex) * 0.299
          + readSample(data, pixelIndex + 1) * 0.587
          + readSample(data, pixelIndex + 2) * 0.114
        ) / 255,
        gradient: computeGradientAt(data, width, height, x, y),
        weight: 1 - Math.abs(normalizedDistance - 0.5),
      });
    }
  }

  return samples;
}

function filterBoundarySamples(samples: BoundarySample[]) {
  if (samples.length < 8) {
    return samples;
  }

  const luminanceValues = samples
    .map((sample) => sample.luma)
    .sort((left, right) => left - right);
  const lowIndex = Math.floor((luminanceValues.length - 1) * 0.15);
  const highIndex = Math.ceil((luminanceValues.length - 1) * 0.85);
  const low = luminanceValues[lowIndex];
  const high = luminanceValues[highIndex];
  const filtered = samples.filter((sample) => sample.luma >= low && sample.luma <= high);
  return filtered.length >= Math.max(6, Math.floor(samples.length * 0.4))
    ? filtered
    : samples;
}

function interpolateBoundary(samples: BoundarySample[], x: number, y: number) {
  let totalWeight = 0;
  let totalR = 0;
  let totalG = 0;
  let totalB = 0;

  for (const sample of samples) {
    const dx = sample.x - x;
    const dy = sample.y - y;
    const distanceSquared = Math.max(dx * dx + dy * dy, 1);
    const weight = sample.weight / distanceSquared;
    totalWeight += weight;
    totalR += sample.r * weight;
    totalG += sample.g * weight;
    totalB += sample.b * weight;
  }

  if (totalWeight <= 0) {
    return null;
  }

  return {
    r: totalR / totalWeight,
    g: totalG / totalWeight,
    b: totalB / totalWeight,
  };
}

function getBoundaryStats(samples: BoundarySample[]): PatchStats | null {
  let totalWeight = 0;
  let totalR = 0;
  let totalG = 0;
  let totalB = 0;
  let totalGradient = 0;

  for (const sample of samples) {
    totalWeight += sample.weight;
    totalR += sample.r * sample.weight;
    totalG += sample.g * sample.weight;
    totalB += sample.b * sample.weight;
    totalGradient += sample.gradient * sample.weight;
  }

  if (totalWeight <= 0) {
    return null;
  }

  return {
    r: totalR / totalWeight,
    g: totalG / totalWeight,
    b: totalB / totalWeight,
    gradient: totalGradient / totalWeight,
  };
}

function computePatchStats(
  data: DustPixels,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radiusPx: number,
): PatchStats | null {
  const radius = Math.ceil(radiusPx);
  const radiusSquared = radiusPx * radiusPx;
  let totalR = 0;
  let totalG = 0;
  let totalB = 0;
  let totalGradient = 0;
  let count = 0;

  for (let dy = -radius; dy <= radius; dy += 2) {
    for (let dx = -radius; dx <= radius; dx += 2) {
      if (dx * dx + dy * dy > radiusSquared) {
        continue;
      }
      const x = Math.round(cx + dx);
      const y = Math.round(cy + dy);
      if (x < 0 || y < 0 || x >= width || y >= height) {
        continue;
      }

      const pixelIndex = (y * width + x) * strideOf(data);
      totalR += readSample(data, pixelIndex);
      totalG += readSample(data, pixelIndex + 1);
      totalB += readSample(data, pixelIndex + 2);
      totalGradient += computeGradientAt(data, width, height, x, y);
      count += 1;
    }
  }

  if (count === 0) {
    return null;
  }

  return {
    r: totalR / count,
    g: totalG / count,
    b: totalB / count,
    gradient: totalGradient / count,
  };
}

function findBestPatch(
  originalData: DustPixels,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radiusPx: number,
  boundaryStats: PatchStats,
) {
  const candidateAngles = 16;
  const searchRadii = [radiusPx * 2.1, radiusPx * 2.9, radiusPx * 3.9];
  let bestDx = 0;
  let bestDy = 0;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const searchRadius of searchRadii) {
    for (let index = 0; index < candidateAngles; index += 1) {
      const angle = (index / candidateAngles) * TAU;
      const dx = Math.round(Math.cos(angle) * searchRadius);
      const dy = Math.round(Math.sin(angle) * searchRadius);
      const patchCenterX = cx + dx;
      const patchCenterY = cy + dy;
      if (patchCenterX < 0 || patchCenterY < 0 || patchCenterX >= width || patchCenterY >= height) {
        continue;
      }

      const patchStats = computePatchStats(originalData, width, height, patchCenterX, patchCenterY, radiusPx);
      if (!patchStats) {
        continue;
      }

      const score = (
        Math.abs(patchStats.r - boundaryStats.r)
        + Math.abs(patchStats.g - boundaryStats.g)
        + Math.abs(patchStats.b - boundaryStats.b)
        + Math.abs(patchStats.gradient - boundaryStats.gradient) * 120
      );

      if (score < bestScore) {
        bestScore = score;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  return { dx: bestDx, dy: bestDy };
}

function repairSpotMark(
  data: DustPixels,
  originalData: DustPixels,
  width: number,
  height: number,
  mark: SpotDustMark,
  diagonal: number,
) {
  const radiusPx = Math.max(1, mark.radius * diagonal);
  const cx = clamp(mark.cx * width, 0, Math.max(width - 1, 0));
  const cy = clamp(mark.cy * height, 0, Math.max(height - 1, 0));

  const boundarySamples = filterBoundarySamples(buildBoundarySamples(originalData, width, height, cx, cy, radiusPx));
  if (boundarySamples.length === 0) {
    return;
  }
  const boundaryStats = getBoundaryStats(boundarySamples);
  if (!boundaryStats) {
    return;
  }

  const patch = findBestPatch(originalData, width, height, cx, cy, radiusPx, boundaryStats);
  const patchStats = computePatchStats(
    originalData,
    width,
    height,
    cx + patch.dx,
    cy + patch.dy,
    radiusPx,
  );

  const markFeather = mark.source === 'manual' ? 0.4 : 0.48;
  const markReach = mark.source === 'manual' ? 1.02 : 1.12;
  const padding = Math.ceil(radiusPx * (mark.source === 'manual' ? 1.12 : 1.35));
  const left = clamp(Math.floor(cx - padding), 0, Math.max(width - 1, 0));
  const top = clamp(Math.floor(cy - padding), 0, Math.max(height - 1, 0));
  const right = clamp(Math.ceil(cx + padding), left, Math.max(width - 1, 0));
  const bottom = clamp(Math.ceil(cy + padding), top, Math.max(height - 1, 0));
  const sigma = Math.max(radiusPx * markFeather, 0.5);
  const sigmaSquared = sigma * sigma;
  // Detected marks are centred and measured, so the whole defect is replaced and
  // only the rim fades. A plain Gaussian leaves a faint ring of dust.
  const detected = mark.source === 'auto' || mark.suggested === true;
  const core = radiusPx * 0.62;
  const rim = Math.max(radiusPx * 0.22, 0.5);

  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const distance = Math.hypot(dx, dy);
      if (distance > radiusPx * markReach) {
        continue;
      }

      const mask = detected
        ? Math.exp(-(Math.max(0, distance - core) ** 2) / (2 * rim * rim))
        : Math.exp(-(distance * distance) / (2 * sigmaSquared));
      const pixelIndex = (y * width + x) * strideOf(data);
      const interpolated = interpolateBoundary(boundarySamples, x, y);
      if (!interpolated) {
        continue;
      }

      const srcX = Math.round(x + patch.dx);
      const srcY = Math.round(y + patch.dy);
      let reconstructed: MeanColor = interpolated;

      if (srcX >= 0 && srcY >= 0 && srcX < width && srcY < height && patchStats) {
        const srcIndex = (srcY * width + srcX) * strideOf(originalData);
        reconstructed = {
          r: interpolated.r + (readSample(originalData, srcIndex) - patchStats.r),
          g: interpolated.g + (readSample(originalData, srcIndex + 1) - patchStats.g),
          b: interpolated.b + (readSample(originalData, srcIndex + 2) - patchStats.b),
        };
      }

      writeSample(data, pixelIndex, readSample(data, pixelIndex) * (1 - mask) + reconstructed.r * mask);
      writeSample(data, pixelIndex + 1, readSample(data, pixelIndex + 1) * (1 - mask) + reconstructed.g * mask);
      writeSample(data, pixelIndex + 2, readSample(data, pixelIndex + 2) * (1 - mask) + reconstructed.b * mask);
    }
  }
}

function sampleColor(data: DustPixels, width: number, height: number, x: number, y: number): MeanColor | null {
  if (x < 0 || y < 0 || x >= width || y >= height) {
    return null;
  }

  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = x - x0;
  const ty = y - y0;

  const index00 = (y0 * width + x0) * strideOf(data);
  const index10 = (y0 * width + x1) * strideOf(data);
  const index01 = (y1 * width + x0) * strideOf(data);
  const index11 = (y1 * width + x1) * strideOf(data);

  const sampleChannel = (channelOffset: number) => {
    const top = readSample(data, index00 + channelOffset) * (1 - tx) + readSample(data, index10 + channelOffset) * tx;
    const bottom = readSample(data, index01 + channelOffset) * (1 - tx) + readSample(data, index11 + channelOffset) * tx;
    return top * (1 - ty) + bottom * ty;
  };

  return {
    r: sampleChannel(0),
    g: sampleChannel(1),
    b: sampleChannel(2),
  };
}

function averageColors(colors: MeanColor[]) {
  if (colors.length === 0) {
    return null;
  }

  let totalR = 0;
  let totalG = 0;
  let totalB = 0;

  for (const color of colors) {
    totalR += color.r;
    totalG += color.g;
    totalB += color.b;
  }

  return {
    r: totalR / colors.length,
    g: totalG / colors.length,
    b: totalB / colors.length,
  };
}

function getNearestSegmentInfo(path: Array<{ x: number; y: number }>, x: number, y: number) {
  let bestDistance = Infinity;
  let best:
    | {
      distance: number;
      projX: number;
      projY: number;
      tangentX: number;
      tangentY: number;
      segmentIndex: number;
      t: number;
    }
    | null = null;

  for (let index = 1; index < path.length; index += 1) {
    const start = path[index - 1];
    const end = path[index];
    const segmentX = end.x - start.x;
    const segmentY = end.y - start.y;
    const lengthSquared = segmentX * segmentX + segmentY * segmentY;
    if (lengthSquared <= 0) {
      continue;
    }

    const t = clamp(
      ((x - start.x) * segmentX + (y - start.y) * segmentY) / lengthSquared,
      0,
      1,
    );
    const projX = start.x + segmentX * t;
    const projY = start.y + segmentY * t;
    const distance = Math.hypot(x - projX, y - projY);
    if (distance >= bestDistance) {
      continue;
    }

    const length = Math.sqrt(lengthSquared);
    bestDistance = distance;
    best = {
      distance,
      projX,
      projY,
      tangentX: segmentX / length,
      tangentY: segmentY / length,
      segmentIndex: index,
      t,
    };
  }

  return best;
}

// Whether a point lies closer to the path than `limit`.
function isNearPath(path: Array<{ x: number; y: number }>, x: number, y: number, limit: number) {
  const limitSquared = limit * limit;
  for (let index = 1; index < path.length; index += 1) {
    const start = path[index - 1];
    const segmentX = path[index].x - start.x;
    const segmentY = path[index].y - start.y;
    const lengthSquared = segmentX * segmentX + segmentY * segmentY;
    if (lengthSquared <= 0) {
      continue;
    }
    const t = clamp(((x - start.x) * segmentX + (y - start.y) * segmentY) / lengthSquared, 0, 1);
    const dx = x - (start.x + segmentX * t);
    const dy = y - (start.y + segmentY * t);
    if (dx * dx + dy * dy < limitSquared) {
      return true;
    }
  }
  return false;
}

// The parts of one row that can lie within `reach` of the path, as merged
// [first, last] columns in order. A long diagonal hair covers a sliver of its
// bounding box, so testing the whole box takes far longer than the repair.
function rowSpansNearPath(path: Array<{ x: number; y: number }>, y: number, reach: number, left: number, right: number) {
  const spans: Array<[number, number]> = [];
  for (let index = 1; index < path.length; index += 1) {
    const a = path[index - 1];
    const b = path[index];
    if (Math.min(a.y, b.y) > y + reach || Math.max(a.y, b.y) < y - reach) {
      continue;
    }
    let x0 = a.x;
    let x1 = b.x;
    if (a.y !== b.y) {
      const at = (rowY: number) => a.x + (b.x - a.x) * clamp((rowY - a.y) / (b.y - a.y), 0, 1);
      x0 = at(y - reach);
      x1 = at(y + reach);
    }
    const first = Math.max(left, Math.floor(Math.min(x0, x1) - reach));
    const last = Math.min(right, Math.ceil(Math.max(x0, x1) + reach));
    if (first <= last) {
      spans.push([first, last]);
    }
  }
  spans.sort((one, other) => one[0] - other[0]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const previous = merged[merged.length - 1];
    if (previous && span[0] <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], span[1]);
    } else {
      merged.push(span);
    }
  }
  return merged;
}

// Safety multiplier on top of the measured defect half-width when picking the
// inpaint coverage radius. >1 because measured widths slightly underestimate
// the visible extent (anti-aliasing on the edges of the defect, sub-pixel feathering).
const PATH_WIDTH_SAFETY = 1.6;

type PathDonor = {
  // Constant offset (in source pixels) from a defect pixel to its donor pixel.
  // The donor is a strip running parallel to the defect, used to copy
  // high-frequency texture (grain) into the inpainted region.
  dx: number;
  dy: number;
  // Mean color of the donor patch — subtracted from the donor pixel to keep
  // only its high-frequency component, which is then added on top of the
  // smooth side-sample average. Mirrors the structure+texture trick used in
  // repairSpotMark / interpolateBoundary.
  meanR: number;
  meanG: number;
  meanB: number;
  // Whether a usable donor was actually found. When false the inpainter falls
  // back to a pure low-pass blend (the previous behavior).
  found: boolean;
};

function findPathDonor(
  originalData: DustPixels,
  width: number,
  height: number,
  cx: number,
  cy: number,
  normalX: number,
  normalY: number,
  tangentX: number,
  tangentY: number,
  halfWidthPx: number,
): PathDonor {
  // Target = average color/gradient of pixels that are clearly outside the
  // defect, sampled symmetrically on both flanks. This is what we expect the
  // donor strip to resemble in low-frequency terms.
  const targetOffsets = [halfWidthPx * 1.6, halfWidthPx * 2.2];
  let targetR = 0;
  let targetG = 0;
  let targetB = 0;
  let targetGradient = 0;
  let targetCount = 0;
  for (const offset of targetOffsets) {
    for (const sign of [-1, 1]) {
      const sx = cx + normalX * offset * sign;
      const sy = cy + normalY * offset * sign;
      const sample = sampleColor(originalData, width, height, sx, sy);
      if (!sample) {
        continue;
      }
      targetR += sample.r;
      targetG += sample.g;
      targetB += sample.b;
      targetGradient += computeGradientAt(originalData, width, height, Math.round(sx), Math.round(sy));
      targetCount += 1;
    }
  }
  if (targetCount === 0) {
    return { dx: 0, dy: 0, meanR: 0, meanG: 0, meanB: 0, found: false };
  }
  targetR /= targetCount;
  targetG /= targetCount;
  targetB /= targetCount;
  targetGradient /= targetCount;

  // Donor candidates: parallel strips offset perpendicular to the path. Two
  // along-path nudges (0, ±halfWidth*2) let the search slide the strip a bit
  // to find a similar piece of texture without crossing the defect again.
  // Donors must sit clearly outside the defect band — start at 2.4× halfWidth.
  const perpendicularDistances = [
    halfWidthPx * 2.4,
    halfWidthPx * 3.4,
    halfWidthPx * 4.6,
  ];
  const tangentialShifts = [0, halfWidthPx * 2, -halfWidthPx * 2];
  const patchRadius = Math.max(halfWidthPx, 1.5);

  let bestScore = Number.POSITIVE_INFINITY;
  let bestDx = 0;
  let bestDy = 0;
  let bestStats: PatchStats | null = null;

  for (const perpDist of perpendicularDistances) {
    for (const tangentShift of tangentialShifts) {
      for (const sign of [-1, 1]) {
        const dx = normalX * perpDist * sign + tangentX * tangentShift;
        const dy = normalY * perpDist * sign + tangentY * tangentShift;
        const candidateX = cx + dx;
        const candidateY = cy + dy;
        if (candidateX < 0 || candidateY < 0 || candidateX >= width || candidateY >= height) {
          continue;
        }

        const stats = computePatchStats(originalData, width, height, candidateX, candidateY, patchRadius);
        if (!stats) {
          continue;
        }

        const score = (
          Math.abs(stats.r - targetR)
          + Math.abs(stats.g - targetG)
          + Math.abs(stats.b - targetB)
          + Math.abs(stats.gradient - targetGradient) * 120
        );
        if (score < bestScore) {
          bestScore = score;
          bestDx = dx;
          bestDy = dy;
          bestStats = stats;
        }
      }
    }
  }

  if (!bestStats) {
    return { dx: 0, dy: 0, meanR: 0, meanG: 0, meanB: 0, found: false };
  }

  return {
    dx: bestDx,
    dy: bestDy,
    meanR: bestStats.r,
    meanG: bestStats.g,
    meanB: bestStats.b,
    found: true,
  };
}

function repairPathMark(
  data: DustPixels,
  originalData: DustPixels,
  width: number,
  height: number,
  mark: PathDustMark,
  diagonal: number,
) {
  const fallbackRadiusPx = Math.max(1, mark.radius * diagonal);
  const pixelPath = mark.points.map((point) => ({
    x: clamp(point.x * width, 0, Math.max(width - 1, 0)),
    y: clamp(point.y * height, 0, Math.max(height - 1, 0)),
  }));
  if (pixelPath.length < 2) {
    return;
  }

  // Per-point effective half-width in source pixels. Each entry is the radius
  // (half-width × safety) the inpainter should cover at the corresponding
  // path point. Falls back to mark.radius for manual marks or detections that
  // predate widthAlongPath.
  const halfWidthsPx: number[] = pixelPath.map((_, index) => {
    const widthNormalized = mark.widthAlongPath?.[index];
    if (widthNormalized === undefined) {
      return fallbackRadiusPx;
    }
    const halfWidthPx = (widthNormalized * diagonal) / 2;
    // Never collapse below the mark's radius — the detector's per-component
    // estimate is a useful lower bound when local width measurement is noisy.
    return Math.max(fallbackRadiusPx, halfWidthPx * PATH_WIDTH_SAFETY);
  });

  const maxHalfWidth = halfWidthsPx.reduce((acc, value) => Math.max(acc, value), fallbackRadiusPx);
  // Feather extends beyond the solid-replacement core. Outer cutoff is the
  // half-width plus a multiple of the feather sigma so we compute padding from
  // the same value used at the per-pixel coverage check below.
  const featherCutoffMultiple = 2.5;

  // Per path point: a donor offset into a parallel strip of clean texture,
  // searched once and reused for every defect pixel that projects onto its
  // surrounding segments. This is what makes the path inpaint preserve film
  // grain instead of producing a low-pass blur — analogous to findBestPatch
  // in repairSpotMark.
  const donors: PathDonor[] = pixelPath.map((point, index) => {
    const prev = pixelPath[Math.max(0, index - 1)];
    const next = pixelPath[Math.min(pixelPath.length - 1, index + 1)];
    const tdx = next.x - prev.x;
    const tdy = next.y - prev.y;
    const tlen = Math.hypot(tdx, tdy);
    let tangentX = 1;
    let tangentY = 0;
    if (tlen > 0) {
      tangentX = tdx / tlen;
      tangentY = tdy / tlen;
    }
    const normalX = -tangentY;
    const normalY = tangentX;
    return findPathDonor(
      originalData,
      width,
      height,
      point.x,
      point.y,
      normalX,
      normalY,
      tangentX,
      tangentY,
      halfWidthsPx[index],
    );
  });
  const xs = pixelPath.map((point) => point.x);
  const ys = pixelPath.map((point) => point.y);
  const padding = Math.ceil(maxHalfWidth * (1 + featherCutoffMultiple * 0.6) + 2);
  const left = clamp(Math.floor(Math.min(...xs) - padding), 0, Math.max(width - 1, 0));
  const top = clamp(Math.floor(Math.min(...ys) - padding), 0, Math.max(height - 1, 0));
  const right = clamp(Math.ceil(Math.max(...xs) + padding), left, Math.max(width - 1, 0));
  const bottom = clamp(Math.ceil(Math.max(...ys) + padding), top, Math.max(height - 1, 0));

  // The widest cutoff any pixel below can have.
  const maxReach = maxHalfWidth + Math.max(maxHalfWidth * 0.6, 0.75) * featherCutoffMultiple;

  for (let y = top; y <= bottom; y += 1) {
    for (const [first, last] of rowSpansNearPath(pixelPath, y, maxReach, left, right)) {
      for (let x = first; x <= last; x += 1) {
        const segment = getNearestSegmentInfo(pixelPath, x, y);
        if (!segment) {
          continue;
        }

        // Interpolate the half-width across the current segment using the
        // projection parameter so width transitions are smooth along tapered defects.
        const startHalfWidth = halfWidthsPx[segment.segmentIndex - 1] ?? fallbackRadiusPx;
        const endHalfWidth = halfWidthsPx[segment.segmentIndex] ?? fallbackRadiusPx;
        const localHalfWidth = Math.max(
          startHalfWidth * (1 - segment.t) + endHalfWidth * segment.t,
          fallbackRadiusPx,
        );
        // Feather sigma controls the soft transition outside the core. Scaling
        // with halfWidth keeps thin and thick defects looking equally smooth.
        const featherSigma = Math.max(localHalfWidth * 0.6, 0.75);
        const cutoffDistance = localHalfWidth + featherSigma * featherCutoffMultiple;
        if (segment.distance > cutoffDistance) {
          continue;
        }

        const normalX = -segment.tangentY;
        const normalY = segment.tangentX;
        // Sampling offsets must be outside the (widened) defect band so we
        // never pull defect pixels into the inpaint reference.
        const sideOffsets = [
          localHalfWidth * 1.4,
          localHalfWidth * 1.9,
          localHalfWidth * 2.35,
        ];
        const leftSamples: MeanColor[] = [];
        const rightSamples: MeanColor[] = [];

        // Several samples along the hair, so that single grains do not turn into
        // streaks where the sides of a bend converge.
        for (const offset of sideOffsets) {
          for (const shift of [-0.7, 0, 0.7]) {
            for (const side of [-1, 1]) {
              const sampleX = segment.projX + normalX * offset * side + segment.tangentX * localHalfWidth * shift;
              const sampleY = segment.projY + normalY * offset * side + segment.tangentY * localHalfWidth * shift;
              if (isNearPath(pixelPath, sampleX, sampleY, localHalfWidth * 1.2)) {
                continue;
              }
              const sample = sampleColor(originalData, width, height, sampleX, sampleY);
              if (sample) {
                (side < 0 ? leftSamples : rightSamples).push(sample);
              }
            }
          }
        }

        const leftMean = averageColors(leftSamples);
        const rightMean = averageColors(rightSamples);
        const smooth = averageColors(
          [leftMean, rightMean].filter((color): color is MeanColor => color !== null),
        );
        if (!smooth) {
          continue;
        }

        // Structure + texture decomposition: `smooth` is the low-frequency
        // local color, `donor` provides the high-frequency detail (grain,
        // texture) by copying the offset of a parallel donor pixel from its
        // own patch mean. Same trick as repairSpotMark uses for spots.
        const startDonor = donors[segment.segmentIndex - 1];
        const endDonor = donors[segment.segmentIndex];
        const donor = (segment.t < 0.5 ? startDonor : endDonor) ?? startDonor;
        let reconstructed: MeanColor = smooth;
        if (donor && donor.found) {
          const srcX = Math.round(x + donor.dx);
          const srcY = Math.round(y + donor.dy);
          // On a curved hair the donor pixel can fall on the hair itself, which
          // would paste a faint copy of it beside the repair.
          if (!isNearPath(pixelPath, srcX, srcY, localHalfWidth * 1.3) && srcX >= 0 && srcY >= 0 && srcX < width && srcY < height) {
            const srcIndex = (srcY * width + srcX) * strideOf(originalData);
            reconstructed = {
              r: smooth.r + (readSample(originalData, srcIndex) - donor.meanR),
              g: smooth.g + (readSample(originalData, srcIndex + 1) - donor.meanG),
              b: smooth.b + (readSample(originalData, srcIndex + 2) - donor.meanB),
            };
          }
        }

        // Solid replacement inside the measured defect width, Gaussian feather
        // beyond it. This guarantees the defect interior is fully covered (no
        // visible residue along the defect length) while keeping the boundary
        // soft enough to disappear into the surrounding texture.
        let mask: number;
        if (segment.distance <= localHalfWidth) {
          mask = 1;
        } else {
          const beyond = segment.distance - localHalfWidth;
          mask = Math.exp(-(beyond * beyond) / (2 * featherSigma * featherSigma));
        }
        const pixelIndex = (y * width + x) * strideOf(data);
        writeSample(data, pixelIndex, readSample(data, pixelIndex) * (1 - mask) + reconstructed.r * mask);
        writeSample(data, pixelIndex + 1, readSample(data, pixelIndex + 1) * (1 - mask) + reconstructed.g * mask);
        writeSample(data, pixelIndex + 2, readSample(data, pixelIndex + 2) * (1 - mask) + reconstructed.b * mask);
      }
    }
  }
}

type MarkProgress = (done: number, total: number) => void;

function repairMarks(data: DustPixels, originalData: DustPixels, width: number, height: number, marks: DustMark[], onProgress?: MarkProgress) {
  const diagonal = Math.hypot(width, height);
  const step = Math.max(1, Math.ceil(marks.length / 20));
  for (const [index, mark] of sortMarksLargestFirst(marks).entries()) {
    if (index % step === 0) onProgress?.(index, marks.length);
    if (mark.kind === 'path') {
      repairPathMark(data, originalData, width, height, mark, diagonal);
    } else {
      repairSpotMark(data, originalData, width, height, mark, diagonal);
    }
  }
}

export function applyDustRemoval(
  imageData: ImageData,
  dustRemoval?: DustRemovalSettings | null,
  onProgress?: MarkProgress,
) {
  const marks = getRepairMarks(dustRemoval);
  if (marks.length > 0) {
    const { data, width, height } = imageData;
    repairMarks(data, new Uint8ClampedArray(data), width, height, marks, onProgress);
  }
  return imageData;
}

// Repairs a 16-bit RGB source without touching it. With no marks the source
// itself is returned.
export function applyDustRemoval16(
  source: Uint16Array,
  width: number,
  height: number,
  dustRemoval?: DustRemovalSettings | null,
  onProgress?: MarkProgress,
) {
  const marks = getRepairMarks(dustRemoval);
  if (marks.length === 0) {
    return source;
  }
  const repaired = source.slice();
  repairMarks(repaired, source, width, height, marks, onProgress);
  return repaired;
}
