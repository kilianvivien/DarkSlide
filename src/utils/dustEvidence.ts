import { DustAutoDetectMode, DustMark, DustPathPoint, FilmBaseSample, PathDustMark, SpotDustMark } from '../types';
import { detectDustMarks } from './dustDetection';

// Automatic dust detection on the scan itself, before any conversion.
//
// `detectDustMarks` proposes marks on a picture of the scan's density, so the
// answer does not move with the look, the film base or the exposure. Each
// proposal is then measured on the full-size scan. Dust lies on top of the
// film: it blocks every colour alike, it is sharper than the lens-softened
// picture, and nothing around it looks the same. Dust that is out of focus is
// looked for separately, on even ground only (`findSoftSpots`), and dust on the
// scanner by comparing frames (`scannerDust.ts`). A small spot that passes all
// three is repaired, and so is a hair on an even background. Anything plausible
// but less certain is only suggested (`review`). Marks without evidence are
// dropped.
//
// Limits were chosen on the film bench and on marks labelled by hand; see
// Docs/film-bench-findings.md.
//
// The desktop app measures RAWs with a Rust copy, crates/darkslide-core/src/dust_search.rs:
// everything here except `judgeSpot`, `judgeLine` and `judgeDust`, which decide
// for both. Change both together, then run `npm run bench:analysis`.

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

const DETECTION_MAX_DIMENSION = 3072;
// The "Maximum Defect Width" slider is in pixels of a 2048 px picture.
const RADIUS_REFERENCE_DIMENSION = 2048;
const NEGATIVE_DENSITY_RANGE = 1.8;
const SLIDE_DENSITY_RANGE = 3;

type Triple = [number, number, number];

const tables = new Map<number, Float32Array>();
function densityTable(data: DustSource['data']) {
  return densityTableOf(data instanceof Uint16Array ? 65536 : 256);
}

/** The density of each code. Made once: do not change it, or transfer it away. */
export function densityTableOf(size: 256 | 65536) {
  const known = tables.get(size);
  if (known) return known;
  const table = Float32Array.from({ length: size }, (_, code) => {
    const value = code / (size - 1);
    const light = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return -Math.log10(Math.max(1e-4, light));
  });
  tables.set(size, table);
  return table;
}

function quantile(values: number[], amount: number) {
  if (values.length === 0) return 0;
  values.sort((left, right) => left - right);
  return values[Math.floor((values.length - 1) * amount)];
}

const middle = (values: Triple) => values[0] + values[1] + values[2] - Math.max(...values) - Math.min(...values);

export function filmBaseDensity(table: Float32Array, { r, g, b }: FilmBaseSample): Triple {
  const scale = (table.length - 1) / 255;
  return [r, g, b].map((code) => table[Math.round(code * scale)]) as Triple;
}

function baseDensity(source: DustSource, table: Float32Array, filmBase: FilmBaseSample | null): Triple {
  if (filmBase) return filmBaseDensity(table, filmBase);
  const step = Math.max(1, Math.floor(Math.sqrt((source.width * source.height) / 20000)));
  return [0, 1, 2].map((channel) => {
    const values: number[] = [];
    for (let y = 0; y < source.height; y += step) {
      for (let x = 0; x < source.width; x += step) {
        values.push(table[source.data[(y * source.width + x) * source.channels + channel]]);
      }
    }
    return quantile(values, 0.01);
  }) as Triple;
}

// Density above the film base as an 8-bit picture, averaged over `reduction`
// pixels. Dust is always bright here, on negatives and slides alike.
function densityPicture(source: DustSource, table: Float32Array, base: Triple, range: number, bounds: DustBounds, reduction: number) {
  const width = Math.max(1, Math.floor(bounds.width / reduction));
  const height = Math.max(1, Math.floor(bounds.height / reduction));
  const picture = new Uint8ClampedArray(width * height * 4).fill(255);
  const count = reduction * reduction;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let row = 0; row < reduction; row += 1) {
        let offset = ((bounds.y + y * reduction + row) * source.width + bounds.x + x * reduction) * source.channels;
        for (let column = 0; column < reduction; column += 1, offset += source.channels) {
          red += table[source.data[offset]];
          green += table[source.data[offset + 1]];
          blue += table[source.data[offset + 2]];
        }
      }
      const target = (y * width + x) * 4;
      // A little room below the base keeps its grain from being cut off.
      picture[target] = (255 * (red / count - base[0] + 0.15)) / range;
      picture[target + 1] = (255 * (green / count - base[1] + 0.15)) / range;
      picture[target + 2] = (255 * (blue / count - base[2] + 0.15)) / range;
    }
  }
  return new ImageData(picture, width, height);
}

export interface SpotEvidence {
  // Density added over the surroundings: middle channel, and the difference
  // between the channels.
  signal: number;
  colour: number;
  // Densest detail nearby and the spread right around the spot, as a share
  // of the signal.
  surroundings: number;
  // The same area without its brightest and darkest tenth, so that other dust
  // nearby does not count.
  uneven: number;
  rough: number;
  // Spread of small block averages nearby, as a share of the signal. Grain
  // averages out; foliage, water and edges do not.
  texture: number;
  // Steepest rise across two pixels, as a share of the signal.
  sharpness: number;
}

const TEXTURE_BLOCK = 6;

export function measureSpot(source: DustSource, table: Float32Array, mark: SpotDustMark): SpotEvidence {
  const { data, width, height, channels } = source;
  const radius = mark.radius * Math.hypot(width, height);
  const cx = mark.cx * width;
  const cy = mark.cy * height;
  const reach = Math.ceil(radius * 3 + 24);
  const inside: number[][] = [[], [], []];
  const ring: number[][] = [[], [], []];
  const ringMean: number[] = [];
  const wide: number[] = [];
  const at = (x: number, y: number) => {
    const offset = (y * width + x) * channels;
    return (table[data[offset]] + table[data[offset + 1]] + table[data[offset + 2]]) / 3;
  };
  let slope = 0;
  for (let y = Math.max(1, Math.floor(cy - reach)); y < Math.min(height - 1, cy + reach); y += 1) {
    for (let x = Math.max(1, Math.floor(cx - reach)); x < Math.min(width - 1, cx + reach); x += 1) {
      const distance = Math.hypot(x - cx, y - cy);
      if (distance > reach) continue;
      const offset = (y * width + x) * channels;
      if (distance <= radius) {
        for (let channel = 0; channel < 3; channel += 1) inside[channel].push(table[data[offset + channel]]);
        slope = Math.max(slope, Math.abs(at(x + 1, y) - at(x - 1, y)), Math.abs(at(x, y + 1) - at(x, y - 1)));
      } else if (distance <= radius * 1.5 + 6) {
        for (let channel = 0; channel < 3; channel += 1) ring[channel].push(table[data[offset + channel]]);
        ringMean.push(at(x, y));
      }
      if (distance > radius * 1.3 + 2) wide.push(at(x, y));
    }
  }
  const blocks: number[] = [];
  for (let y = Math.max(0, Math.floor(cy - reach)); y + TEXTURE_BLOCK <= Math.min(height, cy + reach); y += TEXTURE_BLOCK) {
    for (let x = Math.max(0, Math.floor(cx - reach)); x + TEXTURE_BLOCK <= Math.min(width, cx + reach); x += TEXTURE_BLOCK) {
      const half = TEXTURE_BLOCK / 2;
      const distance = Math.hypot(x + half - cx, y + half - cy);
      if (distance > reach || distance < radius * 1.3 + 2 + half * 1.5) continue;
      let sum = 0;
      for (let row = 0; row < TEXTURE_BLOCK; row += 1) {
        for (let column = 0; column < TEXTURE_BLOCK; column += 1) sum += at(x + column, y + row);
      }
      blocks.push(sum / TEXTURE_BLOCK ** 2);
    }
  }
  const added = [0, 1, 2].map((channel) => quantile(inside[channel], 0.97) - quantile(ring[channel], 0.5)) as Triple;
  const signal = middle(added);
  const share = 1 / Math.max(signal, 1e-3);
  return {
    signal,
    colour: (Math.max(...added) - Math.min(...added)) * share,
    surroundings: (quantile(wide, 0.99) - quantile(wide, 0.5)) * share,
    uneven: (quantile(wide, 0.9) - quantile(wide, 0.1)) * share,
    rough: (quantile(ringMean, 0.9) - quantile(ringMean, 0.1)) * share,
    texture: (quantile(blocks, 0.95) - quantile(blocks, 0.05)) * share,
    sharpness: slope * share,
  };
}

export type DustVerdict = 'repair' | 'review' | 'drop';

// Low repairs only the surest marks and suggests nothing. High repairs the same
// marks as normal and suggests more.
export type DustLevel = 'low' | 'normal' | 'high';

export const DUST_LEVEL_SENSITIVITY: Record<DustLevel, number> = { low: 20, normal: 50, high: 80 };

export function getDustLevel(sensitivity: number): DustLevel {
  if (sensitivity < 35) return 'low';
  return sensitivity > 65 ? 'high' : 'normal';
}

export function judgeSpot(evidence: SpotEvidence, level: DustLevel = 'normal'): DustVerdict {
  const { signal, colour, surroundings, uneven, rough, texture, sharpness } = evidence;
  if (level === 'low') {
    return signal >= 0.1 && surroundings <= 0.5 && texture <= 0.4 && rough <= 0.4 && colour <= 0.3
      && sharpness >= 0.78 + surroundings * 0.5 ? 'repair' : 'drop';
  }
  // On smooth ground such as a sky, dust often lies near other dust, which
  // must not be mistaken for busy detail. A stronger neighbour is more likely a
  // row of lights.
  if (signal >= 0.1 && surroundings <= 1 && uneven <= 0.25 && rough <= 0.25 && colour <= 0.2 && sharpness >= 0.75) return 'repair';
  const loose = level === 'high';
  if (signal < 0.05 || surroundings > (loose ? 0.8 : 0.55) || colour > 0.6 + rough || sharpness < 0.68) return 'drop';
  const certain = surroundings <= 0.5
    && texture <= 0.8
    // On rough ground, picture detail can pass every other test.
    && rough <= 0.6
    && colour <= 0.35 + rough
    // The more the surroundings resemble the spot, the sharper it must be.
    && sharpness >= 0.72 + surroundings * 0.4;
  if (certain) return 'repair';
  // Only what is worth a look: neither faint nor lost in busy detail.
  return loose || (signal >= 0.12 && texture <= 1 && surroundings <= 0.45) ? 'review' : 'drop';
}

export interface LineEvidence {
  // Typical density added along the line; negative where dye was scraped off.
  signal: number;
  // Share of the line that stands out, on both sides, from its surroundings.
  coverage: number;
  colour: number;
  // Difference between the two sides of the line: large along an edge.
  imbalance: number;
  // Spread along the surroundings, as a share of the signal.
  rough: number;
  // Steepest rise across the line over two pixels, as a share of the signal.
  sharpness: number;
  // Length as a share of the scan's diagonal, and the largest distance from a
  // straight line as a share of the length.
  length: number;
  bend: number;
}

export function measureLine(source: DustSource, table: Float32Array, mark: PathDustMark): LineEvidence {
  const { data, width, height, channels } = source;
  const diagonal = Math.hypot(width, height);
  const points = mark.points.map((point) => ({ x: point.x * width, y: point.y * height }));
  const read = (x: number, y: number): Triple | null => {
    const px = Math.round(x);
    const py = Math.round(y);
    if (px < 0 || py < 0 || px >= width || py >= height) return null;
    const offset = (py * width + px) * channels;
    return [table[data[offset]], table[data[offset + 1]], table[data[offset + 2]]];
  };
  const mean = (samples: Array<Triple | null>): Triple => {
    const kept = samples.filter((sample): sample is Triple => sample !== null);
    return [0, 1, 2].map((channel) => kept.reduce((sum, sample) => sum + sample[channel], 0) / Math.max(1, kept.length)) as Triple;
  };
  const side = Math.max(4, mark.radius * diagonal * 1.6);
  const rows: Array<{ added: Triple; left: number; right: number; slope: number }> = [];
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (length === 0) continue;
    const nx = -(to.y - from.y) / length;
    const ny = (to.x - from.x) / length;
    for (let step = 0; step < length; step += 3) {
      const x = from.x + ((to.x - from.x) * step) / length;
      const y = from.y + ((to.y - from.y) * step) / length;
      const strip = (offset: number) => mean([-1, 0, 1].map((along) => read(x + nx * offset + ny * along, y + ny * offset - nx * along)));
      const left = mean([strip(-side), strip(-side - 2)]);
      const right = mean([strip(side), strip(side + 2)]);
      const around = left.map((value, channel) => (value + right[channel]) / 2) as Triple;
      // The centreline is only good to a pixel or two.
      const reach = Math.max(3, Math.ceil(side / 1.6));
      const across = Array.from({ length: reach * 2 + 1 }, (_, position) => position - reach).map((offset) => strip(offset).map((value, channel) => value - around[channel]) as Triple);
      const strongest = across.reduce((best, candidate) => (Math.abs(middle(candidate)) > Math.abs(middle(best)) ? candidate : best));
      const profile = across.map(middle);
      const slope = profile.slice(2).reduce((steepest, value, position) => Math.max(steepest, Math.abs(value - profile[position])), 0);
      rows.push({ added: strongest, left: middle(left), right: middle(right), slope });
    }
  }
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    length += Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
  }
  const [start, end] = [points[0], points[points.length - 1]];
  const chord = Math.hypot(end.x - start.x, end.y - start.y);
  const bend = Math.max(...points.map((point) => (chord < 1
    ? Math.hypot(point.x - start.x, point.y - start.y)
    : Math.abs((end.x - start.x) * (point.y - start.y) - (end.y - start.y) * (point.x - start.x)) / chord)));
  const signal = quantile(rows.map((row) => middle(row.added)), 0.5);
  const size = Math.max(Math.abs(signal), 1e-3);
  const surroundings = rows.flatMap((row) => [row.left, row.right]);
  return {
    signal,
    coverage: rows.filter((row) => (middle(row.added) * Math.sign(signal)) > size * 0.5).length / Math.max(1, rows.length),
    colour: quantile(rows.map((row) => (Math.max(...row.added) - Math.min(...row.added)) / size), 0.5),
    imbalance: quantile(rows.map((row) => Math.abs(row.left - row.right) / size), 0.5),
    rough: (quantile(surroundings, 0.9) - quantile(surroundings, 0.1)) / size,
    sharpness: quantile(rows.map((row) => row.slope / size), 0.5),
    length: length / diagonal,
    bend: bend / Math.max(length, 1),
  };
}

export function judgeLine(evidence: LineEvidence, level: DustLevel = 'normal'): DustVerdict {
  const { signal, coverage, colour, imbalance, rough, sharpness, length, bend } = evidence;
  // Hairs block light. Dark lines are nearly always cracks, cables and edges,
  // so a scratch has to lie on a very even background to be suggested.
  if (Math.abs(signal) < 0.04 || coverage < 0.8 || colour > 0.45 || imbalance > 0.2
    || rough > (level === 'high' ? 0.5 : signal > 0 ? 0.36 : 0.2)
    || sharpness < (level === 'high' ? 0.72 : 0.76)) return 'drop';
  const certain = signal > 0 && coverage >= 0.95 && colour <= 0.36 && imbalance <= 0.12
    && rough <= 0.26 && sharpness >= 0.75 + rough * 0.3
    // A long straight line may be a cable, however sharp.
    && (bend >= 0.05 || length <= 0.02);
  if (certain) return 'repair';
  return level === 'low' ? 'drop' : 'review';
}

export interface DustScanOptions {
  sensitivity: number;
  maxRadius: number;
  mode: DustAutoDetectMode;
  filmBase: FilmBaseSample | null;
  isSlide?: boolean;
  // The part of the scan to look at, in source pixels.
  bounds?: DustBounds;
}

const PROPOSAL_SENSITIVITY = 75;

export function proposeDust(source: DustSource, table: Float32Array, options: DustScanOptions): DustMark[] {
  const bounds = options.bounds ?? { x: 0, y: 0, width: source.width, height: source.height };
  const sourceMax = Math.max(source.width, source.height);
  const reduction = Math.max(1, Math.round(sourceMax / DETECTION_MAX_DIMENSION));
  const base: Triple = options.isSlide ? [0, 0, 0] : baseDensity(source, table, options.filmBase);
  const picture = densityPicture(source, table, base, options.isSlide ? SLIDE_DENSITY_RANGE : NEGATIVE_DENSITY_RANGE, bounds, reduction);
  const radius = options.maxRadius * (sourceMax / reduction / Math.min(RADIUS_REFERENCE_DIMENSION, sourceMax));
  const spanX = picture.width * reduction;
  const spanY = picture.height * reduction;
  const radiusScale = Math.hypot(spanX, spanY) / Math.hypot(source.width, source.height);
  const place = (point: DustPathPoint) => ({
    x: (bounds.x + point.x * spanX) / source.width,
    y: (bounds.y + point.y * spanY) / source.height,
  });
  // Each proposal is judged afterwards, so the search itself is the same at every
  // level. High therefore repairs exactly what normal repairs.
  return detectDustMarks(picture, PROPOSAL_SENSITIVITY, radius, options.mode, { generous: true }).map((mark) => {
    if (mark.kind === 'path') {
      return {
        ...mark,
        points: mark.points.map(place),
        radius: mark.radius * radiusScale,
        widthAlongPath: mark.widthAlongPath?.map((value) => value * radiusScale),
      };
    }
    const centre = place({ x: mark.cx, y: mark.cy });
    return { ...mark, cx: centre.x, cy: centre.y, radius: mark.radius * radiusScale };
  });
}

// Dust away from the plane of focus, often on the sensor or the light, is larger
// and soft. Its edge says nothing then, so it counts only as a lone, neutral
// spot on even ground such as a sky, where nothing else looks like it. Sizes
// are in blocks of about 1/1500 of the scan, which average the grain away.
const SOFT_GRID = 1500;
const SOFT_MAX_DIAMETER = 8;
const SOFT_MIN_SIGNAL = 0.035;
// Denser than this it would be a light, the moon or a detail of the picture.
const SOFT_MAX_SIGNAL = 0.2;
// Times the spread of the averaged grain.
const SOFT_MIN_CONTRAST = 5;
const SOFT_MAX_GRAIN = 0.013;
// Density from the middle to the rim. A sky changes slowly; more is an edge.
const SOFT_MAX_SLOPE = 0.03;
const SOFT_REACH = 25;
const SOFT_CLEARANCE = 9;
// Lamps shine in dark places, which are nearly clear on a negative.
const SOFT_MIN_GROUND = 0.15;

export function findSoftSpots(source: DustSource, table: Float32Array, options: DustScanOptions): SpotDustMark[] {
  const { data, channels } = source;
  const bounds = options.bounds ?? { x: 0, y: 0, width: source.width, height: source.height };
  const sourceMax = Math.max(source.width, source.height);
  const block = Math.max(1, Math.round(sourceMax / SOFT_GRID));
  const width = Math.floor(bounds.width / block);
  const height = Math.floor(bounds.height / block);
  if (width <= SOFT_REACH * 2 || height <= SOFT_REACH * 2) return [];
  const base = middle(baseDensity(source, table, options.filmBase));

  const layers = [0, 1, 2].map(() => new Float32Array(width * height));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sum = [0, 0, 0];
      for (let row = 0; row < block; row += 1) {
        let offset = ((bounds.y + y * block + row) * source.width + bounds.x + x * block) * channels;
        for (let column = 0; column < block; column += 1, offset += channels) {
          for (let channel = 0; channel < 3; channel += 1) sum[channel] += table[data[offset + channel]];
        }
      }
      for (let channel = 0; channel < 3; channel += 1) layers[channel][y * width + x] = sum[channel] / block ** 2;
    }
  }
  const smooth = (x: number, y: number, channel: number) => {
    let sum = 0;
    for (let row = -1; row <= 1; row += 1) {
      for (let column = -1; column <= 1; column += 1) sum += layers[channel][(y + row) * width + x + column];
    }
    return sum / 9;
  };
  const grey = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) grey[y * width + x] = (smooth(x, y, 0) + smooth(x, y, 1) + smooth(x, y, 2)) / 3;
  }

  const found: SpotDustMark[] = [];
  const maxDiameter = Math.min(SOFT_MAX_DIAMETER, (2 * options.maxRadius * sourceMax) / Math.min(RADIUS_REFERENCE_DIMENSION, sourceMax) / block);
  const edge = SOFT_REACH + 1;
  for (let y = edge; y < height - edge; y += 1) {
    for (let x = edge; x < width - edge; x += 1) {
      const top = grey[y * width + x];
      const least = top - SOFT_MIN_SIGNAL * 0.6;
      // Cheap first look: lighter on all four sides, and the densest nearby.
      if (grey[y * width + x - 12] > least || grey[y * width + x + 12] > least
        || grey[(y - 12) * width + x] > least || grey[(y + 12) * width + x] > least) continue;
      let isTop = true;
      for (let row = -4; row <= 4 && isTop; row += 1) {
        for (let column = -4; column <= 4 && isTop; column += 1) isTop = grey[(y + row) * width + x + column] <= top;
      }
      if (!isTop) continue;

      // A sky gets lighter towards the horizon. Take that slope out first, or
      // it passes for uneven ground.
      let slopeX = 0;
      let slopeY = 0;
      let weight = 0;
      const around: Array<[row: number, column: number, value: number]> = [];
      for (let row = -SOFT_REACH; row <= SOFT_REACH; row += 1) {
        for (let column = -SOFT_REACH; column <= SOFT_REACH; column += 1) {
          const distance = Math.hypot(row, column);
          if (distance > SOFT_REACH) continue;
          const value = grey[(y + row) * width + x + column];
          around.push([row, column, value]);
          if (distance <= SOFT_CLEARANCE) continue;
          slopeX += value * column;
          slopeY += value * row;
          weight += column * column;
        }
      }
      if ((Math.hypot(slopeX, slopeY) / weight) * SOFT_REACH > SOFT_MAX_SLOPE) continue;
      const ground: number[] = [];
      let lightest = Infinity;
      for (const [row, column, value] of around) {
        const flat = value - (slopeX * column + slopeY * row) / weight;
        if (Math.hypot(row, column) > SOFT_CLEARANCE) ground.push(flat);
        else lightest = Math.min(lightest, flat);
      }
      const level = quantile(ground, 0.5);
      const signal = top - level;
      if (signal < SOFT_MIN_SIGNAL || signal > SOFT_MAX_SIGNAL) continue;
      if (!options.isSlide && level - base < SOFT_MIN_GROUND) continue;
      const grain = (quantile(ground, 0.84) - quantile(ground, 0.16)) / 2;
      // Even ground is grain and nothing else: little of it, and no more
      // outliers than chance gives. A few blocks may be other dust.
      if (grain > SOFT_MAX_GRAIN || signal < grain * SOFT_MIN_CONTRAST
        || quantile(ground, 0.98) - level > grain * 2.9 || level - quantile(ground, 0.01) > grain * 2.8
        || level - quantile(ground, 0.003) > grain * 3.5) continue;

      // Dust only adds density. Something lighter right beside it is a crack or
      // an edge in the picture.
      if (level - lightest > grain * 3.8) continue;

      // The spot itself: everything joined to its centre above a height.
      const shapeAbove = (limit: number) => {
        const joined = new Set([y * width + x]);
        let farthest = 0;
        for (const cell of joined) {
          const cellX = cell % width;
          const cellY = (cell - cellX) / width;
          farthest = Math.max(farthest, Math.hypot(cellX - x, cellY - y));
          if (farthest > SOFT_CLEARANCE) break;
          for (const next of [cell - 1, cell + 1, cell - width, cell + width]) if (grey[next] - level > limit) joined.add(next);
        }
        return { diameter: 2 * Math.sqrt(joined.size / Math.PI), farthest };
      };
      const { diameter, farthest } = shapeAbove(signal / 2);
      // Long shapes are hairs or details, which `measureLine` looks at. A hair
      // can be brighter in one place, so its fainter rest counts too.
      const whole = shapeAbove(Math.max(signal * 0.3, grain * 2.5));
      if (diameter > maxDiameter || farthest > diameter * 0.85 || whole.farthest > whole.diameter * 0.95) continue;

      const added = [0, 1, 2].map((channel) => {
        const around = Array.from({ length: 16 }, (_, index) => {
          const angle = (index * Math.PI) / 8;
          return smooth(Math.round(x + Math.cos(angle) * SOFT_CLEARANCE), Math.round(y + Math.sin(angle) * SOFT_CLEARANCE), channel);
        });
        return smooth(x, y, channel) - quantile(around, 0.5);
      }) as Triple;
      if (Math.max(...added) - Math.min(...added) > middle(added) * 0.5 + grain * 2) continue;

      found.push({
        id: `dust-auto-${crypto.randomUUID()}`,
        kind: 'spot',
        source: 'auto',
        cx: (bounds.x + (x + 0.5) * block) / source.width,
        cy: (bounds.y + (y + 0.5) * block) / source.height,
        // Out to where the soft edge has faded into the grain.
        radius: ((Math.max(farthest, diameter / 2) * 1.6 + 1) * block) / Math.hypot(source.width, source.height),
      });
    }
  }
  return found;
}

type ScanSize = Pick<DustSource, 'width' | 'height'>;

function isAt(source: ScanSize, spot: SpotDustMark, mark: DustMark) {
  const points = mark.kind === 'spot' ? [{ x: mark.cx, y: mark.cy }] : mark.points;
  const reach = (spot.radius + mark.radius) * Math.hypot(source.width, source.height);
  return points.some((point) => Math.hypot((point.x - spot.cx) * source.width, (point.y - spot.cy) * source.height) < reach);
}

/** What the scan shows of dust, before anything is decided. */
export interface DustFindings {
  proposals: Array<{ mark: SpotDustMark; evidence: SpotEvidence } | { mark: PathDustMark; evidence: LineEvidence }>;
  soft: SpotDustMark[];
}

export function looksForSoftSpots(options: DustScanOptions) {
  return options.mode !== 'scratches' && getDustLevel(options.sensitivity) !== 'low';
}

export function measureDust(source: DustSource, options: DustScanOptions, onChecked?: (done: number, total: number) => void): DustFindings {
  const table = densityTable(source.data);
  const proposed = proposeDust(source, table, options);
  const step = Math.max(1, Math.ceil(proposed.length / 20));
  return {
    proposals: proposed.map((mark, index) => {
      if (index % step === 0) onChecked?.(index, proposed.length);
      return mark.kind === 'path'
        ? { mark, evidence: measureLine(source, table, mark) }
        : { mark, evidence: measureSpot(source, table, mark) };
    }),
    soft: looksForSoftSpots(options) ? findSoftSpots(source, table, options) : [],
  };
}

/** `scannerDust`: marks already known from the other frames, see `findScannerDust`. */
export function findDust(source: DustSource, options: DustScanOptions, onChecked?: (done: number, total: number) => void, scannerDust: SpotDustMark[] = []): DustMark[] {
  return judgeDust(source, options, measureDust(source, options, onChecked), scannerDust);
}

/** Decides what to repair, what to ask about and what to leave out. */
export function judgeDust(source: ScanSize, options: DustScanOptions, { proposals, soft }: DustFindings, scannerDust: SpotDustMark[] = []): DustMark[] {
  const level = getDustLevel(options.sensitivity);
  const marks = proposals.flatMap((proposal): DustMark[] => {
    const { mark } = proposal;
    const verdict = 'coverage' in proposal.evidence ? judgeLine(proposal.evidence, level) : judgeSpot(proposal.evidence, level);
    if (verdict === 'drop') return [];
    return [verdict === 'review' ? { ...mark, review: true as const } : mark];
  });
  if (options.mode === 'scratches') return marks;
  // Where both find a speck, the one measured on this frame knows its size.
  const spots = [...soft, ...scannerDust.filter((spot) => !soft.some((other) => isAt(source, spot, other)))];
  return [
    // A crisp mark in the same place already covers it, unless it was a doubt.
    ...marks.filter((mark) => mark.kind === 'path' || !spots.some((spot) => isAt(source, spot, mark))),
    ...spots.filter((spot) => !marks.some((mark) => mark.kind === 'path' && !mark.review && isAt(source, spot, mark))),
  ];
}

export const dustDensityTable = densityTable;
