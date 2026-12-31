// Finds clear film in a scan from evidence about the film itself, in optical
// density. Clear film is smooth, nothing on the film is lighter, and it ends
// in long straight edges against the denser picture or the holder. Bare light
// (past the end of the strip, or through sprocket holes) has the same shape
// but sits a distinct step lighter than the clear film beside it.
//
// The desktop app measures RAWs with a Rust copy of this file,
// crates/darkslide-core/src/film_base.rs. Change both together, then run
// `npm run bench:analysis`.
import type { FilmBaseEstimate } from '../types';

const GRID_CELLS = 250;          // cells along the longer side
const SAMPLES_PER_CELL = 8;      // per axis
const SMOOTH = 0.06;             // max density deviation inside a cell
const PLATEAU_TOLERANCE = 0.045; // density range that still counts as one tone
const EDGE_STEP = 0.05;          // a neighbour this much denser ends the strip
const MIN_EDGE = 0.65;           // share of the film's length one straight edge must cover
const MIN_EDGE_BESIDE_LIGHT = 0.7; // stricter when bare light is involved
const MAX_TILT = 0.035;          // sideways drift per unit of length (2 degrees)
const BARE_LIGHT_STEP = 0.12;    // film base absorbs at least this much
const BARE_LIGHT_MAX_STEP = 1.1;  // the blue of an orange film base reaches 0.95
const MAX_LIGHTER_SHARE = 0.01;  // of the film area, lighter than clear film
const OPAQUE_ABOVE_LIGHTEST = 2.6;
const PICTURE_MAX_STEP = 1.8;    // the picture is at most this much denser than clear film
const MAX_STRIP_WIDTH = 0.2;     // of the scan, for a strip that is not the lightest tone

const CLIPPED = 0.004;           // density of a channel at its clipping point

type Triple = [number, number, number];

interface ClearFilm {
  tone: Triple;
  edge: number;          // share of the film length covered by its best straight edge
  stripWidth: number;
  touchesBorder: boolean;
  passedOver: number;    // lighter or equal strips that were rejected
}

// Cells inside this box (pixels) cannot be film base, but still serve as the
// surroundings of the film outside it.
export interface PixelBox { x: number; y: number; width: number; height: number }

/** The density of each 16-bit code. */
export const FILM_DENSITY = Float32Array.from({ length: 65536 }, (_, i) => {
  const v = i / 65535;
  return -Math.log10(Math.max(1e-5, v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
});

function densityToCode(density: number) {
  const linear = 10 ** -density;
  const encoded = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.min(255, Math.max(1, Math.round(encoded * 25500) / 100));
}

interface Grid {
  width: number;
  height: number;
  density: Float32Array; // three per cell
  mean: Float32Array;
  smooth: Uint8Array;
  usable: Uint8Array;
}

function buildGrid(pixels: ArrayLike<number>, width: number, height: number, stride: 3 | 4, codeScale: number, picture: PixelBox | null): Grid {
  const size = Math.max(1, Math.ceil(Math.max(width, height) / GRID_CELLS));
  const gridWidth = Math.floor(width / size);
  const gridHeight = Math.floor(height / size);
  const step = Math.max(1, Math.floor(size / SAMPLES_PER_CELL));
  const density = new Float32Array(gridWidth * gridHeight * 3);
  const mean = new Float32Array(gridWidth * gridHeight);
  const smooth = new Uint8Array(gridWidth * gridHeight);
  const usable = new Uint8Array(gridWidth * gridHeight);
  for (let gy = 0; gy < gridHeight; gy += 1) {
    for (let gx = 0; gx < gridWidth; gx += 1) {
      const cell = gy * gridWidth + gx;
      let count = 0;
      const sum = [0, 0, 0];
      const squares = [0, 0, 0];
      for (let y = gy * size; y < (gy + 1) * size; y += step) {
        for (let x = gx * size; x < (gx + 1) * size; x += step) {
          const offset = (y * width + x) * stride;
          for (let c = 0; c < 3; c += 1) {
            const value = FILM_DENSITY[Math.round(pixels[offset + c] * codeScale)];
            sum[c] += value;
            squares[c] += value * value;
          }
          count += 1;
        }
      }
      let deviation = 0;
      for (let c = 0; c < 3; c += 1) {
        const average = sum[c] / count;
        density[cell * 3 + c] = average;
        deviation = Math.max(deviation, squares[c] / count - average * average);
      }
      mean[cell] = (density[cell * 3] + density[cell * 3 + 1] + density[cell * 3 + 2]) / 3;
      usable[cell] = picture
        && (gx + 1) * size > picture.x && gx * size < picture.x + picture.width
        && (gy + 1) * size > picture.y && gy * size < picture.y + picture.height ? 0 : 1;
      smooth[cell] = usable[cell] && deviation <= SMOOTH * SMOOTH ? 1 : 0;
    }
  }
  return { width: gridWidth, height: gridHeight, density, mean, smooth, usable };
}

const median = (values: number[]) => {
  values.sort((left, right) => left - right);
  return values[values.length >> 1];
};

// Lightest smooth areas first; each one grows from its lightest cell.
function findPlateaus(grid: Grid) {
  const { width, height, density, mean, smooth } = grid;
  const order: number[] = [];
  for (let cell = 0; cell < mean.length; cell += 1) if (smooth[cell]) order.push(cell);
  order.sort((left, right) => mean[left] - mean[right]);
  const taken = new Uint8Array(mean.length);
  const plateaus: Triple[] = [];
  const minCells = Math.max(6, Math.round(mean.length * 0.0004));
  for (const seed of order) {
    if (taken[seed]) continue;
    if (plateaus.length >= 40) break;
    taken[seed] = 1;
    const members = [seed];
    for (let head = 0; head < members.length; head += 1) {
      const cell = members[head];
      const x = cell % width;
      const y = (cell - x) / width;
      const visit = (next: number) => {
        if (taken[next] || !smooth[next]) return;
        for (let c = 0; c < 3; c += 1) if (Math.abs(density[next * 3 + c] - density[seed * 3 + c]) > PLATEAU_TOLERANCE) return;
        taken[next] = 1;
        members.push(next);
      };
      if (x > 0) visit(cell - 1);
      if (x < width - 1) visit(cell + 1);
      if (y > 0) visit(cell - width);
      if (y < height - 1) visit(cell + width);
    }
    if (members.length < minCells) continue;
    plateaus.push([0, 1, 2].map((c) => median(members.map((cell) => density[cell * 3 + c]))) as Triple);
  }
  return plateaus;
}

// Longest straight edge, near vertical or horizontal, where this tone meets
// something denser. Returned as a share of the film's length in that direction.
function straightEdge(grid: Grid, tone: Triple, bordersPicture = false) {
  const { width, height, density, mean, usable } = grid;
  const toneMean = (tone[0] + tone[1] + tone[2]) / 3;
  const inTone = new Uint8Array(mean.length);
  for (let cell = 0; cell < mean.length; cell += 1) {
    inTone[cell] = usable[cell] && [0, 1, 2].every((c) => Math.abs(density[cell * 3 + c] - tone[c]) <= PLATEAU_TOLERANCE) ? 1 : 0;
  }
  let best = 0;
  let stripWidth = 0;
  for (const vertical of [true, false]) {
    const across = vertical ? width : height;
    const along = vertical ? height : width;
    const at = (a: number, l: number) => (vertical ? l * width + a : a * width + l);
    let filmLength = 0;
    for (let l = 0; l < along; l += 1) {
      let film = 0;
      for (let a = 0; a < across; a += 1) if (mean[at(a, l)] < toneMean + OPAQUE_ABOVE_LIGHTEST) film += 1;
      if (film >= across * 0.1) filmLength += 1;
    }
    if (filmLength < 8) continue;
    const maxDrift = Math.max(1, Math.round(along * MAX_TILT));
    for (const side of [1, -1]) {
      const edges: Array<[number, number]> = [];
      const widths: number[] = [];
      for (let l = 0; l < along; l += 1) {
        for (let a = 0; a < across; a += 1) {
          if (!inTone[at(a, l)]) continue;
          const next = a + side;
          const beyond = a + side * 2;
          if (next < 0 || next >= across || inTone[at(next, l)]) continue;
          const outside = mean[at(beyond >= 0 && beyond < across ? beyond : next, l)];
          if (outside <= toneMean + EDGE_STEP) continue;
          if (bordersPicture) {
            // Look past the holder's soft lip before deciding what is there.
            const far = a + side * 6;
            if (far < 0 || far >= across || mean[at(far, l)] > toneMean + PICTURE_MAX_STEP) continue;
          }
          let run = 1;
          while (a - run * side >= 0 && a - run * side < across && inTone[at(a - run * side, l)]) run += 1;
          edges.push([a, l]);
          widths.push(run);
        }
      }
      if (edges.length < filmLength * MIN_EDGE) continue;
      for (let drift = -maxDrift; drift <= maxDrift; drift += 1) {
        const rows = new Map<number, Uint8Array>();
        const rowWidths = new Map<number, number[]>();
        for (const [index, [a, l]] of edges.entries()) {
          const line = Math.round(a - (drift * l) / along);
          let hit = rows.get(line);
          if (!hit) rows.set(line, hit = new Uint8Array(along));
          hit[l] = 1;
          const known = rowWidths.get(line);
          if (known) known.push(widths[index]); else rowWidths.set(line, [widths[index]]);
        }
        for (const [line, hit] of rows) {
          const neighbour = rows.get(line + 1);
          let covered = 0;
          for (let l = 0; l < along; l += 1) if (hit[l] || neighbour?.[l]) covered += 1;
          if (covered / filmLength > best) {
            best = covered / filmLength;
            stripWidth = median([...rowWidths.get(line)!]) / across;
          }
        }
      }
    }
  }
  let border = 0;
  let borderTone = 0;
  for (let cell = 0; cell < mean.length; cell += 1) {
    const x = cell % width;
    if (x > 0 && x < width - 1 && cell >= width && cell < mean.length - width) continue;
    border += 1;
    borderTone += inTone[cell];
  }
  return { edge: Math.min(1, best), stripWidth, touchesBorder: borderTone > border * 0.05 };
}

function findClearFilm(grid: Grid): ClearFilm | null {
  const plateaus = findPlateaus(grid);
  const meanOf = (tone: Triple) => (tone[0] + tone[1] + tone[2]) / 3;

  const strips = plateaus
    .map((tone) => ({ tone, ...straightEdge(grid, tone) }))
    .filter((entry) => entry.edge >= MIN_EDGE);

  for (const [passedOver, strip] of strips.entries()) {
    const level = meanOf(strip.tone);
    // Fully clipped in every channel: bare light by definition.
    if (strip.tone.every((value) => value < CLIPPED)) continue;
    const isFilmBaseDarker = (other: { tone: Triple }) => other.tone.every((value, c) => {
      const step = value - strip.tone[c];
      return step >= BARE_LIGHT_STEP && step <= BARE_LIGHT_MAX_STEP;
    });
    // Bare light: a second strip one film base darker, with nearly nothing
    // on the film between the two.
    // The holder's lip has the same shape, but borders the opaque holder.
    const below = strips.find((other) => isFilmBaseDarker(other) && straightEdge(grid, other.tone, true).edge >= MIN_EDGE_BESIDE_LIGHT);
    let film = 0;
    let lighter = 0;
    let between = 0;
    let lighterMin = Infinity;
    for (let cell = 0; cell < grid.mean.length; cell += 1) {
      const value = grid.mean[cell];
      if (value < level + OPAQUE_ABOVE_LIGHTEST) film += 1;
      if (value < level - EDGE_STEP - 0.02 && grid.usable[cell]) {
        lighter += 1;
        lighterMin = Math.min(lighterMin, value);
      }
      if (below && grid.smooth[cell] && value > level + EDGE_STEP && value < meanOf(below.tone) - EDGE_STEP) between += 1;
    }
    if (below && between < film * MAX_LIGHTER_SHARE) continue;
    // Something lighter than this strip is fine only when it is bare light:
    // a separate tone a full step away, not a gradual run into the picture.
    if (lighter > film * MAX_LIGHTER_SHARE) {
      let gradual = 0;
      for (let cell = 0; cell < grid.mean.length; cell += 1) {
        const value = grid.mean[cell];
        if (grid.smooth[cell] && value < level - EDGE_STEP - 0.02 && value > level - BARE_LIGHT_STEP) gradual += 1;
      }
      if (gradual > film * MAX_LIGHTER_SHARE) continue;
    }
    const bareLight = lighter > film * 0.001 && lighterMin < level - BARE_LIGHT_STEP;
    if (bareLight && (strip.edge < MIN_EDGE_BESIDE_LIGHT || strip.stripWidth > MAX_STRIP_WIDTH)) continue;
    return { ...strip, passedOver };
  }
  return null;
}

// No clear film in view: the lightest tone in the picture is the closest thing
// to it, and always a little denser. Taken per channel, because the lightest
// areas of the three layers need not coincide.
const LIGHTEST_SHARE = 0.002;
const UNKNOWN_CONFIDENCE = 0.5;

function lightestTone(grid: Grid): { tone: Triple; trusted: boolean } | null {
  const { density, mean, smooth, usable } = grid;
  const collect = (accept: (cell: number) => boolean) => {
    const channels: number[][] = [[], [], []];
    for (let cell = 0; cell < mean.length; cell += 1) {
      if (accept(cell)) for (let c = 0; c < 3; c += 1) channels[c].push(density[cell * 3 + c]);
    }
    channels.forEach((values) => values.sort((left, right) => left - right));
    return channels;
  };
  let channels = collect((cell) => smooth[cell] === 1 && mean[cell] > CLIPPED);
  if (channels[0].length < 8) channels = collect((cell) => usable[cell] === 1);
  if (channels[0].length === 0) return null;
  const pick = (share: number) => channels.map((values) => values[Math.floor(values.length * share)]) as Triple;
  const tone = pick(LIGHTEST_SHARE);
  const level = (tone[0] + tone[1] + tone[2]) / 3;
  // Not a base to build on when the scan has no range, or when much of it is
  // lighter than this tone and was left out as textured or blown.
  let film = 0;
  let lighter = 0;
  for (let cell = 0; cell < mean.length; cell += 1) {
    if (!usable[cell] || mean[cell] > level + OPAQUE_ABOVE_LIGHTEST) continue;
    film += 1;
    if (mean[cell] < level - 2 * EDGE_STEP) lighter += 1;
  }
  const spread = pick(0.95).reduce((widest, value, c) => Math.max(widest, value - tone[c]), 0);
  return { tone, trusted: spread > 2 * EDGE_STEP && lighter <= film * MAX_LIGHTER_SHARE };
}

/** What the scan shows of the film base. The same as `Measure` in film_base.rs. */
export type FilmBaseMeasure =
  | { kind: 'clearFilm'; tone: Triple; edge: number; touchesBorder: boolean; passedOver: number }
  | { kind: 'lightest'; tone: Triple; trusted: boolean };

export function findFilmBase(...scan: Parameters<typeof measureFilmBase>): FilmBaseEstimate | null {
  return toFilmBaseEstimate(measureFilmBase(...scan));
}

export function measureFilmBase(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  stride: 3 | 4,
  codeScale: number, // to 0..65535
  picture: PixelBox | null = null,
): FilmBaseMeasure | null {
  if (width < 8 || height < 8 || pixels.length < width * height * stride) return null;
  const grid = buildGrid(pixels, width, height, stride, codeScale, picture);
  const film = findClearFilm(grid);
  if (film) return { kind: 'clearFilm', tone: film.tone, edge: film.edge, touchesBorder: film.touchesBorder, passedOver: film.passedOver };
  const lightest = lightestTone(grid);
  return lightest && { kind: 'lightest', ...lightest };
}

export function toFilmBaseEstimate(film: FilmBaseMeasure | null): FilmBaseEstimate | null {
  if (!film) return null;
  const sample = { r: densityToCode(film.tone[0]), g: densityToCode(film.tone[1]), b: densityToCode(film.tone[2]) };
  if (film.kind === 'clearFilm') {
    return {
      sample,
      source: film.touchesBorder ? 'outer-border' : 'frame-rebate',
      // From 0.7 at the weakest accepted edge to 1 for an unbroken one.
      confidence: 0.7 + 0.3 * ((film.edge - MIN_EDGE) / (1 - MIN_EDGE)),
      rejectedCandidates: film.passedOver,
      clamped: false,
    };
  }
  return {
    sample,
    source: film.trusted ? 'in-frame' : 'low-confidence',
    confidence: film.trusted ? UNKNOWN_CONFIDENCE : 0,
    rejectedCandidates: 0,
    clamped: false,
  };
}
