import { decodeProfileChannel } from './colorProfiles';
import type { InputProfileSpec } from '../types';
import { clamp } from './math';

const SAMPLES = 60_000;
// Green density above the film base from which something is the opaque holder.
export const HOLDER_STEP = 2.2;

// A coarse grid of green densities above the film base, and the part of it that
// is picture: the holder and a margin along the edges of the film are left out.
export function measurePictureArea(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  stride: 3 | 4,
  channelMax: number,
  filmBaseGreen: number,
  profileId: InputProfileSpec = 'srgb',
) {
  const baseG = clamp(decodeProfileChannel(profileId, filmBaseGreen / 255), 1e-6, 1);
  const step = Math.max(1, Math.round(Math.sqrt((width * height) / SAMPLES)));
  const columns = Math.floor((width - 1) / step) + 1;
  const rows = Math.floor((height - 1) / step) + 1;
  const densities = new Float32Array(columns * rows);
  const filmInColumn = new Uint32Array(columns);
  const filmInRow = new Uint32Array(rows);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const light = decodeProfileChannel(profileId, pixels[(row * step * width + column * step) * stride + 1] / channelMax);
      const density = -Math.log10(Math.max(light, 1e-6) / baseG);
      densities[row * columns + column] = density;
      if (density < HOLDER_STEP) {
        filmInColumn[column] += 1;
        filmInRow[row] += 1;
      }
    }
  }
  const extent = (counts: Uint32Array) => {
    const enough = counts.reduce((most, count) => Math.max(most, count), 0) * 0.6;
    const first = counts.findIndex((count) => count >= enough);
    let last = counts.length - 1;
    while (last > first && counts[last] < enough) last -= 1;
    const margin = (last - first + 1) * 0.06;
    return [Math.ceil(first + margin), Math.floor(last - margin)];
  };
  const [left, right] = extent(filmInColumn);
  const [top, bottom] = extent(filmInRow);
  return { densities, columns, step, left, right, top, bottom };
}
