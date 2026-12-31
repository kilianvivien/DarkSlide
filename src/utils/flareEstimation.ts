import type { FilmBaseSample, InputProfileSpec } from '../types';
import { requireImageKernels } from './imageKernels';

/** Stray light, read from the opaque holder. Zero when none is in view. */
export function estimateFlare(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  filmBase: FilmBaseSample | null = null,
  profile: InputProfileSpec = 'srgb',
) {
  return requireImageKernels().ask({ ask: 'flare', width, height, filmBase, profile }, pixels) as [number, number, number];
}
