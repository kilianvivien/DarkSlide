import type { FilmBaseSample, InputProfileSpec } from '../types';
import { decodeProfileChannel } from './colorProfiles';

// Even dense highlights stay within about 2 density units of clear film, so
// only something darker than this can be the opaque holder.
const OPAQUE_STEP = 2.2;

// Stray light, read from the opaque holder: whatever it shows above black.
// Without a holder in view there is no evidence, and the darkest part of the
// picture is a highlight, not flare. The answer is then zero.
export function estimateFlare(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  filmBase: FilmBaseSample | null = null,
  profileId: InputProfileSpec = 'srgb',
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

  const histograms = [histogramR, histogramG, histogramB];
  const darkest = histograms.map((histogram) => percentileFromHistogram(histogram, target)) as [number, number, number];
  const clear = filmBase
    ? [filmBase.r, filmBase.g, filmBase.b]
    : histograms.map((histogram) => percentileFromHistogram(histogram, totalPixels - target));
  const opaque = darkest.every((value, c) => (
    decodeProfileChannel(profileId, value / 255) <= decodeProfileChannel(profileId, clear[c] / 255) * 10 ** -OPAQUE_STEP
  ));
  return opaque ? darkest : [0, 0, 0];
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
