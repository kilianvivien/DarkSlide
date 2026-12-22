import { normalizeAngle } from './imagePipeline';

export interface PixelRect { x: number; y: number; width: number; height: number }

/**
 * Crops a 16-bit RGB scan turned by a multiple of 90 degrees, copying samples
 * as they are. Returns null for any other angle. The general transform would
 * resample them, and rounding there can put edge pixels just outside the scan.
 */
export function copyQuarterTurn(source: Uint16Array, width: number, height: number, angle: number, crop: PixelRect) {
  const turns = normalizeAngle(angle) / 90;
  const turnedWidth = turns % 2 === 0 ? width : height;
  const turnedHeight = turns % 2 === 0 ? height : width;
  if (!Number.isInteger(turns) || ![crop.x, crop.y, crop.width, crop.height].every(Number.isInteger)
    || crop.x < 0 || crop.y < 0 || crop.x + crop.width > turnedWidth || crop.y + crop.height > turnedHeight) {
    return null;
  }
  // Source index of the turned picture's first pixel, and of one step right and down.
  const [first, right, down] = [
    [0, 1, width],
    [(height - 1) * width, -width, 1],
    [width * height - 1, -1, -width],
    [width - 1, width, -1],
  ][turns];
  const data = new Float32Array(crop.width * crop.height * 3);
  let target = 0;
  for (let y = crop.y; y < crop.y + crop.height; y += 1) {
    let index = (first + y * down + crop.x * right) * 3;
    for (let x = 0; x < crop.width; x += 1) {
      data[target] = source[index] / 65535;
      data[target + 1] = source[index + 1] / 65535;
      data[target + 2] = source[index + 2] / 65535;
      target += 3;
      index += right * 3;
    }
  }
  return data;
}
