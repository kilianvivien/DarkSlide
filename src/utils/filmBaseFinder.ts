// Turns what a scan shows of clear film into an estimate of the film base. The
// scan is measured in Rust, crates/darkslide-core/src/film_base.rs: by the
// desktop app for RAWs, and through WebAssembly for everything else.
import type { FilmBaseEstimate } from '../types';
import { type Pixels, requireImageKernels } from './imageKernels';

const MIN_EDGE = 0.65; // the weakest edge film_base.rs accepts
const UNKNOWN_CONFIDENCE = 0.5;

type Triple = [number, number, number];

// Cells inside this box (pixels) cannot be film base, but still serve as the
// surroundings of the film outside it.
export interface PixelBox { x: number; y: number; width: number; height: number }

function densityToCode(density: number) {
  const linear = 10 ** -density;
  const encoded = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.min(255, Math.max(1, Math.round(encoded * 25500) / 100));
}

/** What the scan shows of the film base. The same as `Measure` in film_base.rs. */
export type FilmBaseMeasure =
  | { kind: 'clearFilm'; tone: Triple; edge: number; touchesBorder: boolean; passedOver: number }
  | { kind: 'lightest'; tone: Triple; trusted: boolean };

export function findFilmBase(...scan: Parameters<typeof measureFilmBase>): FilmBaseEstimate | null {
  return toFilmBaseEstimate(measureFilmBase(...scan));
}

export function measureFilmBase(pixels: Pixels, width: number, height: number, channels: 3 | 4, picture: PixelBox | null = null): FilmBaseMeasure | null {
  if (width < 8 || height < 8 || pixels.length < width * height * channels) return null;
  return requireImageKernels().measureFilmBase(pixels, width, height, channels, picture);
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
